"""Paths, config + prompt loading.

Module-level paths are mutable. `aws._maybe_load_from_ssm` rewrites
CONFIG_FILE and PROMPT_FILE to tmpdir paths when running in SSM mode;
all readers must `from morning_signal import config` and access
`config.CONFIG_FILE` (NOT `from morning_signal.config import CONFIG_FILE`)
so they see the post-rewrite value.
"""

from __future__ import annotations

import logging
import os
import sys
from pathlib import Path
from typing import Any, List, Optional

import yaml
from pydantic import BaseModel, ConfigDict, Field

log = logging.getLogger("morning-signal")

# In local-CLI mode, paths are relative to the user's working directory.
# The runtime can override them via env var or via _maybe_load_from_ssm.
BASE_DIR = Path.cwd()
PROMPT_FILE = BASE_DIR / "prompt.md"
PROMPT_WEEKEND_FILE = BASE_DIR / "prompt_weekend.md"
#: The file given to ``preview``. It wins over every other source, for both editions.
PREVIEW_PROMPT_FILE: Path | None = None
#: Set to one YAML file that holds the settings and, under ``prompts:``, the ``weekday`` and
#: ``weekend`` prompt. For a host whose deployer installs that file with each release.
CONFIG_ENV_VAR = "MORNING_SIGNAL_CONFIG"
CONFIG_FILE = Path(os.environ.get(CONFIG_ENV_VAR) or BASE_DIR / "config.yaml")
EPISODES_DIR = BASE_DIR / "episodes"
SCRIPTS_DIR = BASE_DIR / "scripts"
FEED_FILE = BASE_DIR / "feed.xml"


class _Block(BaseModel):
    """Refuses a key it doesn't know: a misspelt one would switch its setting off in silence."""

    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)


class _Podcast(_Block):
    title: str
    description: str
    author: str = ""
    email: str = ""
    language: str = ""
    category: str = ""
    subcategory: str = ""
    explicit: bool = False
    artwork: str = ""


class _Tts(_Block):
    engine: str = ""
    polly_voice: str = ""
    polly_engine: str = ""
    google_voice: str = ""
    google_language: str = ""
    google_max_sentence_chars: int = 400
    speed: float = 1.0


class _Topic(_Block):
    name: str
    keywords: List[str]
    min_matches: int = 1
    editions: List[str] = []


class _NewsContext(_Block):
    enabled: bool
    required: bool = True
    s3_bucket: str
    s3_key: str = ""


class _Schedule(_Block):
    enabled: bool
    s3_bucket: str = ""
    s3_key: str = ""


class _Notifications(_Block):
    """The Telegram token and chat are secrets: with a settings file they come only from the environment."""

    enabled: bool
    telegram_message_thread_id: Optional[int] = None


class _Prompts(_Block):
    weekday: str = Field(pattern=r"\S")
    weekend: str = Field(pattern=r"\S")


class _Settings(_Block):
    """The file ``MORNING_SIGNAL_CONFIG`` names. Only checks it: each default stays where the setting is read."""

    s3_bucket: str
    s3_region: str = ""
    s3_prefix: str = ""
    base_url: str
    podcast: _Podcast
    tts: _Tts
    llm: Any
    fallback_llm: Any = None
    max_tokens: int = 0
    web_search_max_uses: int = 0
    min_grounding_citations: int = 0
    min_script_words: Any = None
    required_search_topics: List[_Topic] = []
    required_search_topics_fatal: bool = False
    required_search_topics_recover: bool = True
    feed_max_episodes: int = 0
    skip_dates: list = []
    news_context: Optional[_NewsContext] = None
    schedule: Optional[_Schedule] = None
    notifications: Optional[_Notifications] = None
    prompts: _Prompts
    searches: Any = None  # These two are read by the TypeScript version only, which shares the file.
    drill: Any = None


def load_config() -> dict:
    if not CONFIG_FILE.exists():
        log.error(f"Config not found: {CONFIG_FILE}")
        sys.exit(1)
    config = yaml.safe_load(CONFIG_FILE.read_text())
    if os.environ.get(CONFIG_ENV_VAR):
        _Settings.model_validate(config)
    return config


def parse_skip_dates(config: dict) -> frozenset[str]:
    """The operator's per-date skip list (``skip_dates:`` in config.yaml).

    Dates the podcast should NOT be produced at all — travel days, vacations —
    as ISO ``YYYY-MM-DD`` strings. Distinct from the NYSE trading calendar
    (which only reshapes editions: weekends/holidays still ship a weekend AM):
    a skip date suppresses BOTH editions, and the freshness watchdog treats
    the absent episode as expected rather than alerting.

    Malformed entries fail loud here rather than silently never matching a
    run date (a typo like ``2026-7-9`` would otherwise skip nothing, and the
    operator would only find out when the episode they meant to suppress
    shipped anyway).
    """
    from datetime import date as _date

    raw = config.get("skip_dates") or []
    if not isinstance(raw, list):
        raise ValueError(
            f"skip_dates must be a list of YYYY-MM-DD strings, got {type(raw).__name__}"
        )
    validated = []
    for entry in raw:
        try:
            _date.fromisoformat(str(entry))
        except ValueError as exc:
            raise ValueError(
                f"skip_dates entry {entry!r} is not a valid ISO date (YYYY-MM-DD)"
            ) from exc
        validated.append(str(entry))
    return frozenset(validated)


#: Default floor, in spoken words, below which a generated script is not an
#: episode (alpha-engine-config-I11831). Measured basis: 30 AM editions
#: 2026-09-03 -> 10-02 had a lowest *normal* script of ~758 words and one
#: outlier of ~200 words that aired as a 53-second episode; the August
#: short-output incident aired 25 s - 1 min episodes of <= ~296 words. 500 sits
#: 2.5x above the outlier and 0.66x below the lowest normal edition. The value
#: is the operator's call: override with ``min_script_words`` in config.
DEFAULT_MIN_SCRIPT_WORDS = 500


def resolve_min_script_words(config: dict, edition: str) -> int:
    """Return the minimum script length, in words, for ``edition``.

    ``min_script_words`` is either an int (all editions) or a mapping keyed by
    effective edition (``am`` / ``pm`` / ``weekend``) with an optional
    ``default`` key; an edition absent from the mapping gets
    :data:`DEFAULT_MIN_SCRIPT_WORDS`. ``0`` disables the floor for that edition
    (explicit operator choice). A malformed value (negative, non-integer, bool)
    is logged and replaced by the default rather than silently disabling the
    guard -- a typo must not be what removes it.
    """
    raw = config.get("min_script_words", DEFAULT_MIN_SCRIPT_WORDS)
    if isinstance(raw, dict):
        raw = raw.get(edition, raw.get("default", DEFAULT_MIN_SCRIPT_WORDS))
    if isinstance(raw, bool) or not isinstance(raw, int) or raw < 0:
        log.error(
            f"min_script_words={raw!r} is not a non-negative integer; using "
            f"the default {DEFAULT_MIN_SCRIPT_WORDS} for the {edition!r} edition."
        )
        return DEFAULT_MIN_SCRIPT_WORDS
    return raw


def load_prompt(weekend: bool = False) -> str:
    """Load the appropriate prompt for this edition.

    Weekday/trading-day editions use ``prompt.md``; weekend/holiday
    editions use ``prompt_weekend.md``. Both are fully user-customizable
    — self-hosting operators edit them directly (see the ``data/prompt-*``
    starters for ready-made variants). With ``MORNING_SIGNAL_CONFIG`` set,
    both come from that file instead. ``preview`` wins over both.
    """
    if PREVIEW_PROMPT_FILE is None and os.environ.get(CONFIG_ENV_VAR):
        edition = "weekend" if weekend else "weekday"
        return load_config()["prompts"][edition].strip()
    path = PREVIEW_PROMPT_FILE or (PROMPT_WEEKEND_FILE if weekend else PROMPT_FILE)
    if not path.exists():
        log.error(f"Prompt not found: {path}")
        sys.exit(1)
    return path.read_text().strip()
