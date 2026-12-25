"""What the model searched for: one line per search in
``episodes/{date}-{edition}.searches.jsonl``, and the check that each required topic was
searched and aired.

Only Anthropic's transport reports the queries; others report citations, which
:func:`unmet_required_topics` falls back to.
"""

from __future__ import annotations

import json
import logging
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

log = logging.getLogger("morning-signal")


def record_search_events(
    *,
    searches: list[dict[str, Any]],
    date_str: str,
    edition: str,
    episodes_dir: Path,
) -> int:
    """Append one JSONL line per already-extracted search event to
    ``episodes/{date_str}-{edition}.searches.jsonl``.

    The caller has them from ``GroundedResult.searches``.
    """
    if not searches:
        return 0

    ts = datetime.now(timezone.utc).isoformat()
    episodes_dir.mkdir(parents=True, exist_ok=True)
    out_path = episodes_dir / f"{date_str}-{edition}.searches.jsonl"
    with out_path.open("a") as fh:
        for s in searches:
            rec = {"ts": ts, "date": date_str, "edition": edition, **s}
            fh.write(json.dumps(rec) + "\n")

    log.info(
        f"Searches: recorded {len(searches)} queries to {out_path.name}"
    )
    return len(searches)


def unmet_required_topics(
    searches: list[dict[str, Any]],
    required_topics: list[dict[str, Any]],
    edition: str | None = None,
    script: str | None = None,
    citations: list[dict[str, Any]] | None = None,
) -> list[str]:
    """The names of the required topics this draft does not cover.

    A topic is covered when at least ``min_matches`` (default 1) searches contain one of its
    ``keywords`` and, with ``script`` given, one of them is also in the script. The second half
    matters: another segment's search can contain the keyword while the topic itself was never
    written. A provider that does not report its queries is judged by its ``citations``.

    A topic without keywords is skipped, and so is one whose ``editions`` do not name ``edition``.
    Matching ignores case. Example::

        {"name": "Political pulse", "keywords": ["truth social"], "min_matches": 1, "editions": ["am"]}
    """
    queries = [str(s.get("query", "")).lower() for s in searches]
    if queries:
        corpus = queries
    else:
        corpus = [
            " ".join(
                str(c.get(k) or "") for k in ("title", "snippet", "url")
            ).lower()
            for c in (citations or [])
        ]
    script_lc = script.lower() if isinstance(script, str) else None
    edition_lc = edition.lower() if isinstance(edition, str) else None
    unmet: list[str] = []
    for topic in required_topics:
        keywords = [str(k).lower() for k in (topic.get("keywords") or []) if str(k).strip()]
        if not keywords:
            continue
        editions = [str(e).lower() for e in (topic.get("editions") or []) if str(e).strip()]
        if editions and edition_lc is not None and edition_lc not in editions:
            continue
        name = str(topic.get("name") or ", ".join(keywords))
        min_matches = max(1, int(topic.get("min_matches", 1)))
        matches = sum(
            1 for c in corpus if any(kw in c for kw in keywords)
        )
        searched = matches >= min_matches
        aired = script_lc is None or any(kw in script_lc for kw in keywords)
        if not (searched and aired):
            unmet.append(name)
    return unmet
