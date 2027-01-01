"""Exercise the episode connector through a temporary executable on PATH."""

import json
import os
import sys
import tempfile
import unittest
from contextlib import ExitStack
from io import BytesIO
from pathlib import Path
from unittest.mock import Mock, patch

from botocore.exceptions import ClientError

from morning_signal import claude, connector, schedule_override

_DATE = "2026-07-06"
_DRAFT = "Markets opened higher. " * 10


class ConnectorTests(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.program = self.root / "krepis-agent"
        self.program.write_text(f"#!{sys.executable}\n" + """
import json, os, signal, sys
from pathlib import Path

root = Path(__file__).parent
calls = root / "calls"
index = len(calls.read_text().splitlines()) if calls.exists() else 0
with calls.open("a") as out:
    print(json.dumps([sys.argv[1:], os.environ["KREPIS_CALL_SITE"], json.load(sys.stdin)]), file=out)
status, stdout, stderr = json.loads((root / "answers").read_text())[index]
print(stdout, flush=True)
if status is None:
    os.kill(os.getpid(), signal.SIGTERM)
print(stderr, file=sys.stderr)
sys.exit(status)
""")
        self.program.chmod(0o755)
        stack.enter_context(patch.dict(os.environ, PATH=str(self.root)))
        os.environ.pop(claude.LLM_ENV_VAR, None)
        self.config = {
            "llm": '{"provider":"krepis-agent","model":"default.v1"}',
            "s3_bucket": "podcast",
            "min_script_words": {"am": 25},
        }
        self.s3 = Mock()
        self.s3.get_object.side_effect = ClientError(
            {"Error": {"Code": "NoSuchKey"}}, "GetObject"
        )
        enter = stack.enter_context
        enter(patch.object(schedule_override._aws, "_aws_client", return_value=self.s3))
        enter(patch.object(claude, "_aws_client", return_value=self.s3))
        enter(patch.object(claude._config, "EPISODES_DIR", self.root))
        enter(patch.object(claude, "load_prompt", return_value="System prompt"))
        enter(patch.object(claude, "is_non_trading_day", return_value=False))
        self.news = enter(patch.object(claude, "load_news_context", return_value="Daily digest"))
        self.alert = enter(patch("morning_signal.watchdog.send_alert"))
        self.cost = enter(patch.object(claude, "record_result_cost"))
        self.fallback = enter(patch.object(claude, "resolve_fallback_spec"))
        self.answers((0, _DRAFT, ""))

    def answers(self, *answers):
        (self.root / "answers").write_text(json.dumps(answers))

    def generate(self):
        return claude.generate_script(self.config, _DATE, "am")

    def calls(self):
        return [json.loads(line) for line in (self.root / "calls").read_text().splitlines()]

    def override(self, body):
        self.s3.get_object.side_effect = None
        self.s3.get_object.return_value = {"Body": BytesIO(body)}

    def test_missing_override_uses_setting_and_day_prompt_without_alert(self):
        opener = claude.opening_line("am", False)
        self.assertEqual(self.generate(), f"{opener} {_DRAFT.strip()}")
        [(args, site, request)] = self.calls()
        self.assertEqual(args, ["ask", "default.v1"])
        self.assertEqual(site, "episode")
        self.assertEqual(request["system"], "System prompt")
        self.assertIn("Monday, July 6, 2026", request["prompt"])
        self.assertIn("Daily digest", request["prompt"])
        self.assertTrue(request["prompt"].endswith(opener))
        self.alert.assert_not_called()
        self.cost.assert_not_called()

    def test_bucket_choice_is_used_and_recorded_without_schedule_enabled(self):
        self.override(b'{"model":"selected_2-x","extra":true}')
        self.generate()
        self.s3.get_object.assert_called_once_with(Bucket="podcast", Key="schedule/model.json")
        self.assertEqual(self.calls()[0][0], ["ask", "selected_2-x"])
        decision = json.loads((self.root / f"{_DATE}-am.llm_decision.json").read_text())
        self.assertEqual(decision["used_provider"], "krepis-agent")
        self.assertEqual(decision["used_model"], "selected_2-x")
        self.assertFalse(decision["fell_back"])

    def test_unreadable_choice_alerts_without_echoing_input_and_uses_setting(self):
        for body in (b"private", b'{"model":"private/value"}', b'{}', b'null'):
            with self.subTest(body=body):
                self.override(body)
                self.alert.reset_mock()
                with self.assertLogs("morning-signal", "WARNING") as logs:
                    self.generate()
                self.assertEqual(self.calls()[-1][0], ["ask", "default.v1"])
                self.alert.assert_called_once()
                self.assertNotIn("private", self.alert.call_args.args[2] + str(logs.output))
                (self.root / "calls").unlink()

    def test_limit_alert_reports_last_json_error_without_retry_or_fallback(self):
        error = '{"meaning":"Model limit reached","resetsAt":"18:00Z"}'
        self.answers((1, _DRAFT, '{"meaning":"old"}\n' + error + "\nprivate"))
        with self.assertRaises(connector.ConnectorError):
            self.generate()
        self.assertEqual(len(self.calls()), 1)
        self.fallback.assert_not_called()
        self.alert.assert_called_once()
        message = self.alert.call_args.args[2]
        for field in ("default.v1", "Model limit reached", "18:00Z"):
            self.assertIn(field, message)
        self.assertNotIn("private", message)

    def test_interrupted_remake_keeps_previous_decision_and_can_restart(self):
        self.answers((0, _DRAFT, ""), (None, "partial", ""), (0, _DRAFT, ""))
        self.generate()
        path = self.root / f"{_DATE}-am.llm_decision.json"
        previous = path.read_bytes()
        self.override(b'{"model":"replacement"}')
        with self.assertRaises(connector.ConnectorError):
            self.generate()
        self.assertEqual(path.read_bytes(), previous)
        self.s3.put_object.assert_called_once()
        self.override(b'{"model":"replacement"}')
        self.assertTrue(self.generate().endswith(_DRAFT.strip()))
        self.assertEqual(json.loads(path.read_text())["used_model"], "replacement")
        self.assertEqual(len(self.calls()), 3)
        self.alert.assert_called_once()

    def test_denied_bucket_access_does_not_leak_exception_or_block_episode(self):
        denied = ClientError(
            {"Error": {"Code": "AccessDenied", "Message": "private"}}, "GetObject"
        )
        self.s3.get_object.side_effect = denied
        self.s3.put_object.side_effect = RuntimeError("private")
        with self.assertLogs("morning-signal", "WARNING") as logs:
            self.assertTrue(self.generate().endswith(_DRAFT.strip()))
        self.alert.assert_called_once()
        self.assertNotIn("private", self.alert.call_args.args[2] + str(logs.output))

    def test_twenty_words_retries_same_request_and_scrubs_preamble(self):
        opener = claude.opening_line("am", False)
        self.answers((0, "word " * 20, ""), (0, f"Intro\n{opener} {_DRAFT}", ""))
        self.assertEqual(self.generate(), f"{opener} {_DRAFT.strip()}")
        first, second = self.calls()
        self.assertEqual(first, second)
        self.alert.assert_not_called()

    def test_two_tool_calls_abort_even_above_word_floor(self):
        self.answers(*[(0, "<tool_calls>" + _DRAFT, "")] * 2)
        with self.assertRaisesRegex(RuntimeError, "unexecuted tool call"):
            self.generate()
        self.assertEqual(len(self.calls()), 2)
        self.alert.assert_called_once()
        self.fallback.assert_not_called()

    def test_required_digest_failure_prevents_call(self):
        self.news.side_effect = RuntimeError("missing digest")
        with self.assertRaisesRegex(RuntimeError, "missing digest"):
            self.generate()
        self.assertFalse((self.root / "calls").exists())

    def test_unstructured_error_does_not_expose_stderr(self):
        self.answers((1, "", "private"))
        with self.assertRaises(connector.ConnectorError) as raised:
            self.generate()
        self.assertEqual(str(raised.exception), "no answer from the connector")
        self.assertNotIn("private", self.alert.call_args.args[2])

    def test_invalid_setting_is_neither_executed_nor_reported(self):
        self.config["llm"] = '{"provider":"krepis-agent","model":"private/value"}'
        with self.assertRaises(connector.ConnectorError):
            self.generate()
        self.assertFalse((self.root / "calls").exists())
        self.assertNotIn("private", self.alert.call_args.args[2])

    def test_missing_executable_is_connector_error(self):
        self.program.unlink()
        with self.assertRaises(connector.ConnectorError):
            self.generate()
        self.alert.assert_called_once()
