"""What the model is asked for: the edition of the day and the message that requests it."""

from __future__ import annotations

import logging
from dataclasses import dataclass
from datetime import datetime

from krepis.trading_calendar import is_trading_day

from morning_signal.config import load_prompt
from morning_signal.news_context import load_news_context
from morning_signal.schedule_override import (
    derived_topic_guard,
    format_schedule_directive,
    load_schedule_override,
)

log = logging.getLogger("morning-signal")

EDITION_LABELS = {"am": "MORNING", "pm": "EVENING"}

# "The caller passed no schedule entry, load it", as opposed to None, "no entry applies".
LOAD_SCHEDULE = object()


@dataclass(frozen=True)
class EpisodeRequest:
    date_str: str
    edition: str
    weekend: bool
    edition_label: str
    opener: str
    system_prompt: str
    user_content: str
    required_topics: list[dict]
    schedule_entry: dict | None

    @property
    def effective_edition(self) -> str:
        """The edition whose prompt and segments apply: "weekend" on any non-trading day."""
        return "weekend" if self.weekend else self.edition

    @property
    def title(self) -> str:
        """How messages name this episode."""
        return f"{self.edition_label} edition for {friendly_date(self.date_str)}"


def friendly_date(date_str: str) -> str:
    return datetime.strptime(date_str, "%Y-%m-%d").strftime("%A, %B %-d, %Y")


def is_non_trading_day(date_str: str) -> bool:
    """True on weekends and NYSE holidays. Picks the prompt and skips the evening edition."""
    return not is_trading_day(datetime.strptime(date_str, "%Y-%m-%d").date())


def opening_line(edition: str, weekend: bool) -> str:
    """The line every episode begins with. It is asked for in the user message, because the API
    rejects an assistant prefill together with the web search tool."""
    if weekend:
        return "Welcome to Morning Signal, weekend edition."
    if edition == "pm":
        return "Welcome to Morning Signal, evening edition."
    return "Welcome to Morning Signal."


def _schedule_for(config: dict, date_str: str, edition: str, entry: dict | None | object) -> dict | None:
    if entry is LOAD_SCHEDULE:
        entry = load_schedule_override(config, date_str, edition)
    if entry and entry["mode"] == "skip":
        log.info(
            f"schedule: ignoring the skip entry for {date_str}; episode.main decides on skips, "
            f"so this direct call generates regular programming"
        )
        return None
    if entry:
        log.info(f"schedule: applying {entry['mode']} for {date_str}: {entry['topic']}")
    return entry or None


def _required_topics(config: dict, entry: dict | None) -> list[dict]:
    topics = list(config.get("required_search_topics") or [])
    if not entry:
        return topics
    guard = derived_topic_guard(entry)
    # An override replaces the whole lineup, so the regular topics do not apply.
    if entry["mode"] == "override":
        topics = []
    return topics + [guard] if guard else topics


def build_episode_request(
    config: dict,
    date_str: str,
    edition: str,
    schedule_entry: dict | None | object = LOAD_SCHEDULE,
) -> EpisodeRequest:
    """Build the request without calling a model.

    The system prompt never changes between calls, so the provider can cache it; everything
    that depends on the day is in the user message.
    """
    weekend = is_non_trading_day(date_str)
    system_prompt = load_prompt(weekend=weekend)
    label = "WEEKEND" if weekend else EDITION_LABELS[edition]
    opener = opening_line(edition, weekend)
    # Raises when the news digest is enabled and required but missing or stale.
    news_block = load_news_context(config, run_date=date_str)
    entry = _schedule_for(config, date_str, edition, schedule_entry)

    if entry and entry["mode"] == "override":
        instruction = (
            "Generate today's special deep-dive episode per the scheduled "
            "override above, keeping the system prompt's voice and format."
        )
    else:
        instruction = (
            f"Generate today's {label.lower()} episode per the "
            f"system prompt, respecting the News Window for this edition "
            f"(only news/events since the prior edition)."
        )
    parts = [
        f"Today is {friendly_date(date_str)}. This is the {label} edition of Morning Signal.",
        news_block,
        format_schedule_directive(entry, label) if entry else "",
        instruction,
        "Your response MUST begin verbatim with this exact line, "
        "with no preamble or acknowledgement before it:",
        opener,
    ]
    return EpisodeRequest(
        date_str=date_str,
        edition=edition,
        weekend=weekend,
        edition_label=label,
        opener=opener,
        system_prompt=system_prompt,
        user_content="\n\n".join(part for part in parts if part),
        required_topics=_required_topics(config, entry),
        schedule_entry=entry,
    )


def coverage_directive(unmet: list[str], required_topics: list[dict]) -> str:
    """What a second pass adds to the user message: the segments the first draft left out, each
    with its keywords. It asks for the complete edition, because the script is one monologue
    into which a missing segment cannot be spliced."""
    lines = []
    for name in unmet:
        keywords: list[str] = []
        for topic in required_topics:
            words = [str(k) for k in (topic.get("keywords") or []) if str(k).strip()]
            if name == str(topic.get("name") or ", ".join(words)):
                keywords = words
        covering = f" covering {', '.join(keywords)}" if keywords else ""
        lines.append(f"  - {name}: run at least one dedicated web search{covering}, then write its segment.")
    segments = "\n".join(lines)
    return (
        "\n\nCRITICAL COVERAGE CORRECTION. A prior draft of this exact "
        "edition OMITTED the following required segment(s) — they were not "
        "searched and not written. You MUST fix this now:\n"
        f"{segments}\n"
        "For EACH segment listed above: issue at least one dedicated web "
        "search for it BEFORE writing, and include a substantive spoken "
        "segment for it in today's script. Never write these from memory and "
        "never drop them. Produce the COMPLETE edition with every segment in "
        "order — not just the missing ones."
    )
