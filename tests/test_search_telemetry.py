"""One JSONL line per web search, and which required topics a script left uncovered."""

from __future__ import annotations

import json

from morning_signal.search_telemetry import record_search_events, unmet_required_topics


def _record(folder, *searches):
    return record_search_events(
        searches=list(searches), date_str="2026-05-27", edition="am", episodes_dir=folder
    )


def test_each_search_is_one_line_and_a_later_call_appends(tmp_path):
    folder = tmp_path / "not-there-yet"
    first = {"query": "q1", "urls": ["https://a.com/1"], "result_count": 1, "error": None}
    assert _record(folder, first, first | {"query": "q2"}) == 2
    assert _record(folder, first | {"query": "q3"}) == 1

    records = [json.loads(x) for x in (folder / "2026-05-27-am.searches.jsonl").read_text().splitlines()]
    assert [r["query"] for r in records] == ["q1", "q2", "q3"]
    assert records[0].items() >= (first | {"date": "2026-05-27", "edition": "am"}).items()
    assert "ts" in records[0]


def test_a_call_without_searches_leaves_no_file(tmp_path):
    assert _record(tmp_path) == 0
    assert list(tmp_path.iterdir()) == []


# ── unmet_required_topics ────────────────────────────────────────────────────

def _searches(*queries: str) -> list[dict]:
    return [{"query": q, "urls": [], "result_count": 0, "error": None} for q in queries]


def test_no_required_topics_is_a_noop():
    assert unmet_required_topics(_searches("anything"), []) == []


def test_covered_topic_returns_empty():
    searches = _searches("Trump Truth Social posts today", "SPY futures")
    topics = [{"name": "Political pulse", "keywords": ["truth social", "maga"]}]
    assert unmet_required_topics(searches, topics) == []


def test_uncovered_topic_is_reported_by_name():
    searches = _searches("SPY futures", "NVDA earnings")
    topics = [{"name": "Political pulse", "keywords": ["truth social", "maga"]}]
    assert unmet_required_topics(searches, topics) == ["Political pulse"]


def test_matching_is_case_insensitive():
    searches = _searches("Latest MAGA reaction to the bill")
    topics = [{"name": "Political pulse", "keywords": ["maga"]}]
    assert unmet_required_topics(searches, topics) == []


def test_only_uncovered_topics_returned_when_multiple():
    searches = _searches("trump truth social", "AAPL guidance")
    topics = [
        {"name": "Political pulse", "keywords": ["truth social"]},
        {"name": "Seattle local", "keywords": ["seattle", "cascades"]},
    ]
    assert unmet_required_topics(searches, topics) == ["Seattle local"]


def test_min_matches_threshold_enforced():
    searches = _searches("trump rally", "unrelated")  # one political hit
    topics = [{"name": "Political pulse", "keywords": ["trump"], "min_matches": 2}]
    assert unmet_required_topics(searches, topics) == ["Political pulse"]


def test_min_matches_satisfied_by_distinct_queries():
    searches = _searches("trump rally", "trump truth social", "spy")
    topics = [{"name": "Political pulse", "keywords": ["trump"], "min_matches": 2}]
    assert unmet_required_topics(searches, topics) == []


def test_topic_without_keywords_is_skipped():
    # A topic with nothing to match cannot meaningfully gate — never reported.
    topics = [{"name": "Empty", "keywords": []}, {"name": "Missing"}]
    assert unmet_required_topics(_searches("nothing relevant"), topics) == []


def test_topic_name_defaults_to_keywords_when_unnamed():
    searches = _searches("only markets")
    topics = [{"keywords": ["truth social", "maga"]}]
    assert unmet_required_topics(searches, topics) == ["truth social, maga"]


def test_min_matches_floored_at_one():
    # A non-positive min_matches is treated as 1, not "always satisfied".
    searches = _searches("markets only")
    topics = [{"name": "Political", "keywords": ["trump"], "min_matches": 0}]
    assert unmet_required_topics(searches, topics) == ["Political"]


# ── editions scoping ─────────────────────────────────────────────────────────


def test_weekday_only_topic_skipped_on_weekend_edition():
    # The 2026-06-17 false-abort guard: the weekend prompt has no politics, so a
    # weekday-only political topic must NOT abort the weekend pod.
    searches = _searches("frontier models this week", "arxiv papers")
    topics = [{"name": "Political pulse", "keywords": ["trump"], "editions": ["am", "pm"]}]
    assert unmet_required_topics(searches, topics, edition="weekend") == []


def test_scoped_topic_enforced_on_matching_edition():
    searches = _searches("markets only", "nvda")
    topics = [{"name": "Political pulse", "keywords": ["trump"], "editions": ["am", "pm"]}]
    assert unmet_required_topics(searches, topics, edition="am") == ["Political pulse"]


def test_scoped_topic_satisfied_on_matching_edition():
    searches = _searches("trump truth social posts")
    topics = [{"name": "Political pulse", "keywords": ["trump"], "editions": ["am"]}]
    assert unmet_required_topics(searches, topics, edition="am") == []


def test_editions_match_is_case_insensitive():
    searches = _searches("markets only")
    topics = [{"name": "Political", "keywords": ["trump"], "editions": ["AM"]}]
    assert unmet_required_topics(searches, topics, edition="am") == ["Political"]


def test_unscoped_topic_enforced_on_every_edition():
    searches = _searches("markets only")
    topics = [{"name": "Political", "keywords": ["trump"]}]  # no editions
    assert unmet_required_topics(searches, topics, edition="weekend") == ["Political"]


def test_edition_none_makes_scoping_inert():
    # Backward-compat: callers that don't pass an edition enforce every topic.
    searches = _searches("markets only")
    topics = [{"name": "Political", "keywords": ["trump"], "editions": ["am"]}]
    assert unmet_required_topics(searches, topics) == ["Political"]


# ── script presence: segment actually aired (2026-06-29 blind-spot fix) ───────


def test_script_none_is_search_only_backcompat():
    # No script → original search-telemetry-only behavior (every prior test
    # above relies on this default).
    searches = _searches("trump truth social posts")
    topics = [{"name": "Trump", "keywords": ["trump"]}]
    assert unmet_required_topics(searches, topics, script=None) == []


def test_covered_when_searched_and_in_script():
    searches = _searches("trump truth social posts today")
    topics = [{"name": "Trump", "keywords": ["trump"]}]
    script = "Welcome to Morning Signal. On Trump, he posted on Truth Social..."
    assert unmet_required_topics(searches, topics, script=script) == []


def test_searched_but_dropped_from_script_is_unmet():
    # The blind spot: a keyword searched in ANOTHER segment's context (an
    # "Elon Musk / SpaceX" markets search) no longer satisfies a political
    # topic when that topic's own segment never aired.
    searches = _searches("tesla elon musk spacex q2 earnings")  # markets
    topics = [{"name": "Techno-MAGA", "keywords": ["david sacks", "chamath"]}]
    script = "Welcome to Morning Signal. Markets mixed today. Seattle weather."
    assert unmet_required_topics(searches, topics, script=script) == ["Techno-MAGA"]


def test_in_script_but_not_searched_is_unmet():
    # The original concern still holds: a segment written from memory (present
    # in the script) without a grounding search is under-covered.
    searches = _searches("spy futures only")
    topics = [{"name": "Trump", "keywords": ["trump"]}]
    script = "Welcome. Trump said something, written from memory, never searched."
    assert unmet_required_topics(searches, topics, script=script) == ["Trump"]


def test_script_match_is_case_insensitive():
    searches = _searches("Trump Truth Social")
    topics = [{"name": "Trump", "keywords": ["trump"]}]
    assert unmet_required_topics(searches, topics, script="...TRUMP posted...") == []


# ── citations fallback (config#1659 Phase B: query-less transports) ─────────


def test_empty_searches_with_no_citations_is_unmet():
    # Neither queries nor citations available — genuinely ungrounded.
    topics = [{"name": "Political pulse", "keywords": ["maga"]}]
    assert unmet_required_topics([], topics, citations=[]) == ["Political pulse"]


def test_citation_title_satisfies_topic_when_no_queries_exposed():
    # OpenRouter shape: searches is always [] (no query telemetry at all —
    # krepis.llm_search), but citations carry title/snippet/url.
    citations = [{"url": "https://x.com/a", "title": "MAGA reacts to the bill", "snippet": None}]
    topics = [{"name": "Political pulse", "keywords": ["maga"]}]
    assert unmet_required_topics([], topics, citations=citations) == []


def test_citation_snippet_satisfies_topic():
    citations = [{"url": "https://x.com/a", "title": "Markets today", "snippet": "Truth Social post drove volume"}]
    topics = [{"name": "Political pulse", "keywords": ["truth social"]}]
    assert unmet_required_topics([], topics, citations=citations) == []


def test_citation_url_satisfies_topic():
    citations = [{"url": "https://example.com/maga-rally-recap", "title": None, "snippet": None}]
    topics = [{"name": "Political pulse", "keywords": ["maga"]}]
    assert unmet_required_topics([], topics, citations=citations) == []


def test_citation_fallback_still_requires_aired_when_script_given():
    # Same blind-spot rule applies on the citation-fallback path: cited but
    # never actually written into the script is still unmet.
    citations = [{"url": "https://x.com/a", "title": "MAGA reacts", "snippet": None}]
    topics = [{"name": "Political pulse", "keywords": ["maga"]}]
    script = "Welcome to Morning Signal. Markets mixed today. Seattle weather."
    assert unmet_required_topics(
        [], topics, script=script, citations=citations,
    ) == ["Political pulse"]


def test_queries_take_priority_over_citations_when_both_present():
    # Anthropic populates both searches AND citations for the same call —
    # queries stay the primary/richer signal (zero behavior change for the
    # existing Anthropic-transport contract); a citation that would satisfy
    # the topic must not paper over queries that don't.
    searches = _searches("spy futures only")
    citations = [{"url": "https://x.com/a", "title": "maga rally", "snippet": None}]
    topics = [{"name": "Political pulse", "keywords": ["maga"]}]
    assert unmet_required_topics(searches, topics, citations=citations) == ["Political pulse"]


def test_citations_none_defaults_like_empty_list():
    topics = [{"name": "Political pulse", "keywords": ["maga"]}]
    assert unmet_required_topics([], topics, citations=None) == ["Political pulse"]
