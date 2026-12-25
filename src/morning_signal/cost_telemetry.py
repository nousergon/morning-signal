"""What each LLM call cost: one line per call in ``episodes/{date}-{edition}.cost.jsonl``.

Token and request counts are facts; ``cost_usd`` is derived, so old lines can be priced
again with ``krepis.cost.recompute_cost`` when a price changes.
"""

from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import TYPE_CHECKING

from krepis.cost import record_llm_call

if TYPE_CHECKING:

    from krepis.llm import LLMResult

log = logging.getLogger("morning-signal")


def record_result_cost(
    *,
    result: LLMResult,
    date_str: str,
    edition: str,
    episodes_dir: Path,
) -> float:
    """Append the call's record and return its cost in dollars."""
    record = record_llm_call(
        result,
        extra_fields={"date": date_str, "edition": edition},
    )

    episodes_dir.mkdir(parents=True, exist_ok=True)
    out_path = episodes_dir / f"{date_str}-{edition}.cost.jsonl"
    with out_path.open("a") as fh:
        fh.write(json.dumps(record) + "\n")

    cost = float(record["cost_usd"])
    log.info(
        f"Cost: ${cost:.4f} ({record['provider']} {record['model']}, "
        f"in={record['input_tokens']} out={record['output_tokens']} "
        f"search={record['web_search_requests']}, "
        f"source={record['cost_source']})"
    )
    return cost
