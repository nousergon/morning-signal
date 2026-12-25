"""Episodes planned for a date: a schedule in S3 that can change or skip a day's episode.

Off unless ``schedule.enabled`` is set. An entry for the date and edition has one of three modes:
``override`` gives the whole episode to one topic, ``extend`` adds a segment on it to the regular
lineup, and ``skip`` makes no episode (so does the config list ``skip_dates``).

A schedule that cannot be read is reported and the regular episode is made: an episode nobody
wanted beats a missing one. No schedule at all is normal.

The file, written by the console's schedule editor::

    {
      "schema_version": 1,
      "entries": {
        "YYYY-MM-DD": {
          "mode": "override" | "extend" | "skip",
          "topic": "...",         # not needed for skip
          "guidance": "...",      # optional text for the prompt; for skip, the reason
          "editions": ["am"],     # default ["am"], for skip both
          "keywords": ["..."],    # default: the longer words of the topic
          "min_searches": 3       # default 3 for override, 1 for extend
        }
      }
    }

Unknown fields are ignored. Any other ``schema_version`` counts as unreadable.
"""

from __future__ import annotations

import json
import logging
import re
from datetime import datetime, timezone

from morning_signal import aws as _aws
from morning_signal import problems

log = logging.getLogger("morning-signal")

DEFAULT_S3_KEY = "schedule/schedule.json"
APPLIED_PREFIX = "schedule/applied/"
SCHEMA_VERSION = 1

VALID_MODES = ("override", "extend", "skip")
VALID_EDITIONS = ("am", "pm")

_DEFAULT_MIN_SEARCHES = {"override": 3, "extend": 1, "skip": 0}

# A skipped day has no editions at all; override/extend target the AM
# edition unless the entry says otherwise.
_DEFAULT_EDITIONS = {
    "override": ("am",),
    "extend": ("am",),
    "skip": ("am", "pm"),
}

_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

# Words that say nothing about a topic, left out when its keywords are derived.
_STOP_WORDS = frozenset(
    {
        "about", "current", "into", "latest", "state", "that", "their",
        "them", "these", "this", "today", "what", "with", "your",
    }
)


def validate_schedule_manifest(doc: object) -> list[str]:
    """What is wrong with a schedule file, in words; empty when it is valid. The console's editor
    carries the same function, and both sides test it on the same files."""
    errors: list[str] = []
    if not isinstance(doc, dict):
        return ["manifest is not a JSON object"]
    if doc.get("schema_version") != SCHEMA_VERSION:
        errors.append(
            f"schema_version must be {SCHEMA_VERSION} "
            f"(got {doc.get('schema_version')!r})"
        )
    entries = doc.get("entries")
    if not isinstance(entries, dict):
        errors.append("entries missing or not a mapping")
        return errors
    for date_key, entry in entries.items():
        where = f"entries[{date_key!r}]"
        if not isinstance(date_key, str) or not _DATE_RE.match(date_key):
            errors.append(f"{where}: key is not a YYYY-MM-DD date")
        else:
            try:
                datetime.strptime(date_key, "%Y-%m-%d")
            except ValueError:
                errors.append(f"{where}: key is not a real calendar date")
        if not isinstance(entry, dict):
            errors.append(f"{where}: entry is not an object")
            continue
        mode = entry.get("mode")
        if mode not in VALID_MODES:
            errors.append(
                f"{where}: mode must be one of {list(VALID_MODES)} "
                f"(got {mode!r})"
            )
        topic = entry.get("topic")
        if mode == "skip":
            if topic is not None and not isinstance(topic, str):
                errors.append(f"{where}: topic must be a string when present")
        elif not isinstance(topic, str) or not topic.strip():
            errors.append(f"{where}: topic must be a non-empty string")
        guidance = entry.get("guidance")
        if guidance is not None and not isinstance(guidance, str):
            errors.append(f"{where}: guidance must be a string when present")
        editions = entry.get("editions")
        if editions is not None:
            if (
                not isinstance(editions, list)
                or not editions
                or any(e not in VALID_EDITIONS for e in editions)
            ):
                errors.append(
                    f"{where}: editions must be a non-empty subset of "
                    f"{list(VALID_EDITIONS)}"
                )
        keywords = entry.get("keywords")
        if keywords is not None:
            if not isinstance(keywords, list) or any(
                not isinstance(k, str) or not k.strip() for k in keywords
            ):
                errors.append(
                    f"{where}: keywords must be a list of non-empty strings"
                )
        min_searches = entry.get("min_searches")
        if min_searches is not None:
            if not isinstance(min_searches, int) or isinstance(
                min_searches, bool
            ) or min_searches < 1:
                errors.append(f"{where}: min_searches must be an integer >= 1")
    return errors


def _derive_keywords(topic: str) -> list[str]:
    """The words of a topic to look for in the searches: longer than 3 letters, no filler."""
    seen: set[str] = set()
    out: list[str] = []
    for token in re.findall(r"[a-z0-9]+", topic.lower()):
        if len(token) <= 3 or token in _STOP_WORDS or token in seen:
            continue
        seen.add(token)
        out.append(token)
    return out


def _normalize_entry(entry: dict) -> dict:
    """Fill an entry's defaults so downstream code needs no fallbacks."""
    mode = entry["mode"]
    topic = (entry.get("topic") or "").strip()
    keywords = [k.strip() for k in (entry.get("keywords") or []) if k.strip()]
    if not keywords and mode != "skip":
        keywords = _derive_keywords(topic)
    return {
        "mode": mode,
        "topic": topic,
        "guidance": (entry.get("guidance") or "").strip(),
        "editions": list(entry.get("editions") or _DEFAULT_EDITIONS[mode]),
        "keywords": keywords,
        "min_searches": entry.get("min_searches")
        or _DEFAULT_MIN_SEARCHES[mode],
    }


def load_schedule_override(
    config: dict,
    run_date: str,
    edition: str,
) -> dict | None:
    """The entry for this date and edition, with its defaults filled in, or ``None``.

    ``edition`` is "am" or "pm" also on a weekend.
    """
    sched_cfg = config.get("schedule") or {}
    if not sched_cfg.get("enabled"):
        return None

    def _fail(msg: str) -> None:
        problems.report(
            f"The schedule could not be read for the {edition} edition of "
            f"{run_date}: {msg}. Regular programming applies — a deep dive or "
            f"a skip that was scheduled for this day has no effect. Check the "
            f"schedule manifest."
        )

    bucket = sched_cfg.get("s3_bucket") or config.get("s3_bucket")
    if not bucket:
        return _fail("schedule enabled but no s3_bucket resolvable")
    key = sched_cfg.get("s3_key") or DEFAULT_S3_KEY

    try:
        s3 = _aws._aws_client("s3", region_name=config.get("s3_region"))
        resp = s3.get_object(Bucket=bucket, Key=key)
        manifest = json.loads(resp["Body"].read().decode("utf-8"))
    except Exception as e:  # noqa: BLE001 — posture decided below
        from botocore.exceptions import ClientError

        if (
            isinstance(e, ClientError)
            and e.response.get("Error", {}).get("Code") == "NoSuchKey"
        ):
            log.info(
                f"schedule: no manifest at s3://{bucket}/{key} "
                f"(unseeded schedule) — regular programming"
            )
            return None
        return _fail(
            f"could not load manifest from s3://{bucket}/{key} "
            f"({type(e).__name__}: {e})"
        )

    errors = validate_schedule_manifest(manifest)
    if errors:
        return _fail(
            f"manifest at s3://{bucket}/{key} failed validation: "
            + "; ".join(errors)
        )

    entry = manifest["entries"].get(run_date)
    if not entry:
        log.debug(f"schedule: no entry for {run_date}")
        return None

    editions = entry.get("editions") or list(_DEFAULT_EDITIONS[entry["mode"]])
    if edition not in editions:
        log.info(
            f"schedule: entry for {run_date} targets editions {editions}, "
            f"not this {edition} run — regular programming"
        )
        return None

    return _normalize_entry(entry)


def format_schedule_directive(entry: dict, edition_label: str) -> str:
    """What the user message says about the day's entry."""
    guidance = entry["guidance"] or "(none)"
    if entry["mode"] == "override":
        return (
            "SCHEDULED DEEP-DIVE OVERRIDE — TODAY'S EPISODE REPLACES "
            "REGULAR PROGRAMMING.\n"
            f"Today's entire {edition_label.lower()} episode is devoted to "
            f"one deep-dive topic: {entry['topic']}.\n"
            "Do NOT produce the regular segment lineup from the system "
            "prompt. Keep the show's voice, format, pacing, and the "
            "mandatory opening line, but devote every segment of today's "
            "episode to this topic — survey it from multiple angles "
            "(current state of the art, recent developments, key numbers "
            "and names, open questions, what it means for listeners).\n"
            "Ground the episode in live web research: run multiple "
            "dedicated web searches on this topic, from different angles, "
            "BEFORE writing. Never write a deep dive from memory alone.\n"
            f"Operator guidance for this deep dive: {guidance}"
        )
    return (
        "SCHEDULED EXTRA SEGMENT.\n"
        "In ADDITION to the full regular segment lineup from the system "
        f"prompt, today's episode must include one substantive extra "
        f"segment (roughly 2-4 minutes spoken) on: {entry['topic']}.\n"
        "Run at least one dedicated web search for this extra segment "
        "BEFORE writing it. Place it after the regular segments, before "
        "the sign-off.\n"
        f"Operator guidance for this segment: {guidance}"
    )


def derived_topic_guard(entry: dict) -> dict | None:
    """The day's topic as a required search topic, so that it is searched for and not written from
    memory. It names no ``editions``: a weekend run counts as "weekend" there and would skip it."""
    keywords = entry.get("keywords") or []
    if not keywords:
        return None
    return {
        "name": f"Scheduled deep dive: {entry['topic']}",
        "keywords": keywords,
        "min_matches": entry["min_searches"],
    }


def record_applied(
    config: dict, run_date: str, edition: str, entry: dict
) -> None:
    """Tell the console that the entry took effect. A failed write only logs a warning."""
    sched_cfg = config.get("schedule") or {}
    bucket = sched_cfg.get("s3_bucket") or config.get("s3_bucket")
    if not bucket:
        log.warning("schedule: cannot record applied marker (no bucket)")
        return
    key = f"{APPLIED_PREFIX}{run_date}-{edition}.json"
    from morning_signal import __version__

    marker = {
        "schema_version": SCHEMA_VERSION,
        "date": run_date,
        "edition": edition,
        "mode": entry["mode"],
        "topic": entry["topic"],
        "applied_at_utc": datetime.now(timezone.utc).isoformat(),
        "generator_version": __version__,
    }
    try:
        s3 = _aws._aws_client("s3", region_name=config.get("s3_region"))
        s3.put_object(
            Bucket=bucket,
            Key=key,
            Body=json.dumps(marker).encode("utf-8"),
            ContentType="application/json",
        )
        log.info(f"schedule: recorded applied marker s3://{bucket}/{key}")
    except Exception:  # noqa: BLE001 — marker is observability, not the product
        log.warning(
            f"schedule: failed to write applied marker s3://{bucket}/{key} "
            f"(episode continues; console will not show the ✅ badge)",
            exc_info=True,
        )
