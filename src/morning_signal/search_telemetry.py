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
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    pass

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
    """Return the names of required search topics that were under-covered.

    A *required search topic* is a generic, config-driven assertion that the
    model must have grounded at least ``min_matches`` (default 1) of its
    search activity in one of the topic's ``keywords``. It exists to catch the
    failure mode where a global search floor is met but a *specific*
    segment — typically one with no pre-fetched-digest fallback — is silently
    skipped and written from training memory instead of live news.

    Provider-agnostic matching corpus (config#1659, Phase B): the Anthropic
    ``web_search`` server tool exposes the actual query text the model
    issued (``searches[].query``) — the richer, more precise signal, and the
    one every existing topic/keyword config was tuned against, so it stays
    primary whenever present. OpenRouter's ``openrouter:web_search`` server
    tool exposes NO query text at all (see ``krepis.llm_search`` — only
    ``url_citation`` annotations survive the response), so when ``searches``
    is empty this function falls back to matching keywords against
    ``citations`` (title/snippet/url of each returned source). A citation
    hit is a slightly weaker proxy for "the model deliberately searched this
    topic" than a query hit, but it is the ONLY signal that transport
    exposes — and combined with the ``aired`` check below (the topic must
    also appear in the final spoken script) it still closes the same blind
    spot: a segment neither grounded nor written never counts as covered.

    A topic is *covered* only when BOTH hold:

    1. **Searched** — at least ``min_matches`` web-search queries contain one
       of the topic's keywords (the segment was grounded in live news).
    2. **Aired** — when ``script`` is provided, at least one keyword also
       appears in the final spoken script (the segment was actually written,
       not searched-then-dropped, and not merely satisfied by an unrelated
       segment's search).

    Passing ``script=None`` (the default) checks condition 1 only, preserving
    the original search-telemetry-only contract for callers that don't have
    the script. Requiring BOTH closes the blind spot (2026-06-29) where a
    keyword that legitimately appears in *another* segment's search — e.g. an
    "Elon Musk / SpaceX" markets search satisfying a *political* "Techno-MAGA"
    topic — silently passed the guard while that topic's dedicated segment was
    never written. With ``script`` supplied, a topic only counts as covered
    when its own segment demonstrably aired.

    The engine ships NO built-in topics (the default is an empty list, a
    no-op): which segments are search-critical is the operator's editorial
    choice, declared in their config alongside the prompt that defines those
    segments. Matching is case-insensitive substring containment over the
    query string.

    Each ``required_topics`` entry is a dict::

        {"name": "Political pulse", "keywords": ["truth social", "maga"],
         "min_matches": 1, "editions": ["am", "pm"]}

    Entries missing ``keywords`` (or with an empty list) are skipped — a topic
    with nothing to match cannot meaningfully gate. ``min_matches`` defaults to
    1 and is floored at 1.

    ``editions`` (optional) scopes a topic to specific editions. Different
    editions can run different prompts with different segments — e.g. a weekday
    edition with a political-pulse segment and a "weekend" edition with no
    politics at all. A topic with an ``editions`` list is enforced ONLY when
    ``edition`` is one of its values; otherwise it is skipped, so a weekday-only
    topic does not falsely abort the weekend edition that legitimately never
    searches it. Omit ``editions`` (the default) to enforce on every edition.
    Matching is case-insensitive. When ``edition`` is ``None`` the filter is
    inert (every topic enforced) — callers that don't track editions keep the
    original behavior.

    Returns the list of topic ``name``s that were under-covered — either not
    searched ``min_matches`` times, or (when ``script`` is given) searched but
    absent from the spoken script (empty list = every required topic covered).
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
