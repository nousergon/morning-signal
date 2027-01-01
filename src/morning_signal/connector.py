"""Episode requests through the host's krepis connector."""

from __future__ import annotations

import json
import os
import re
import subprocess

PROVIDER = "krepis-agent"
_NO_ANSWER = "no answer from the connector"


class ConnectorError(RuntimeError):
    """The connector could not supply an episode draft."""


def valid_model(name: object) -> bool:
    return isinstance(name, str) and re.fullmatch(r"[A-Za-z0-9._-]{1,100}", name) is not None


def _failure(stderr: bytes) -> str:
    for line in reversed(stderr.splitlines()):
        try:
            detail = json.loads(line)
        except (ValueError, RecursionError):
            continue
        if not isinstance(detail, dict):
            break
        meaning = detail.get("meaning")
        if not isinstance(meaning, str) or not meaning.strip():
            break
        reset = detail.get("resetsAt")
        if isinstance(reset, str) and reset.strip():
            return f"{meaning} (resetsAt: {reset})"
        return meaning
    return _NO_ANSWER


def ask(model: str, system: str, prompt: str) -> str:
    """Ask once. Only the connector's structured error fields are public."""
    if not valid_model(model):
        raise ConnectorError("invalid connector model name")
    try:
        result = subprocess.run(
            [PROVIDER, "ask", model],
            input=json.dumps({"system": system, "prompt": prompt}).encode(),
            capture_output=True,
            env={**os.environ, "KREPIS_CALL_SITE": "episode"},
            timeout=15 * 60,
        )
        if result.returncode:
            raise ConnectorError(_failure(result.stderr))
        return result.stdout.decode("utf-8")
    except (OSError, subprocess.TimeoutExpired, UnicodeError) as exc:
        raise ConnectorError(f"{_NO_ANSWER} ({type(exc).__name__})") from None
