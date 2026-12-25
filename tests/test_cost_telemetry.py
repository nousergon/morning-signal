"""One JSONL line per LLM call, priced by krepis."""

from __future__ import annotations

import json

import pytest
from krepis.llm import LLMResult, LLMUsage

from morning_signal.cost_telemetry import record_result_cost


def test_each_call_is_one_line_with_its_cost_search_fee_included(tmp_path):
    folder = tmp_path / "not-there-yet"
    result = LLMResult(
        text="", model="claude-sonnet-4-6", provider="anthropic", raw_request={},
        usage=LLMUsage(input_tokens=1_000_000, output_tokens=0, web_search_requests=10),
    )
    for _ in range(2):
        cost = record_result_cost(result=result, date_str="2026-05-25", edition="am", episodes_dir=folder)
    # 1M Sonnet input at $3/M and 10 searches at $10/1k.
    assert cost == pytest.approx(3.10)

    records = [json.loads(x) for x in (folder / "2026-05-25-am.cost.jsonl").read_text().splitlines()]
    assert len(records) == 2
    assert records[0].items() >= {"date": "2026-05-25", "edition": "am", "web_search_requests": 10}.items()
    assert records[0]["cost_usd"] == pytest.approx(3.10)
