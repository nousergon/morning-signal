"""What a draft must pass before it becomes an episode, and the clean-up of its opening."""

from __future__ import annotations

import logging
import re

from krepis.llm import GroundedResult

from morning_signal import config as _config
from morning_signal.request import EpisodeRequest, friendly_date

log = logging.getLogger("morning-signal")

# A model told to use a tool it was not given writes the call out as text, and that text would be
# spoken. The prompt always mentions web search, so this happens on providers without it.
_TOOL_CALL = re.compile(r"<\s*(tool_calls|function_calls)\s*>|<\s*invoke\s+name\s*=", re.IGNORECASE)

_HALLUCINATION_TELLS = (
    "as of my last update",
    "as of my knowledge cutoff",
    "i don't have access to real-time",
    "i don't have access to current",
    "according to my training data",
    "my training data only goes up to",
    "my knowledge cutoff",
)


def refuse_unusable(text: str, config: dict, request: EpisodeRequest, model: str) -> None:
    """Raise when the draft is a written-out tool call or shorter than ``min_script_words``.

    ``model`` names the provider and model in the message.
    """
    if _TOOL_CALL.search(text):
        raise RuntimeError(
            f"{request.title}: {model} emitted an unexecuted tool call instead of script "
            f"content ({len(text)} chars): {text[:200]!r} — refusing to publish"
        )
    floor = _config.resolve_min_script_words(config, request.effective_edition)
    words = len(text.split())
    if words < floor:
        raise RuntimeError(
            f"{request.title}: {model} produced a {words}-word script ({len(text)} chars), below "
            f"the {floor}-word floor (min_script_words) — refusing to publish"
        )
    log.info(f"Script length check: {words} words >= floor {floor} ({request.title})")


def _min_citations(config: dict) -> int:
    if "min_web_searches" in config and "min_grounding_citations" not in config:
        log.warning(
            "DEPRECATED: min_web_searches is retired in favour of min_grounding_citations "
            "(same meaning, 0 disables). Update your config."
        )
        return config["min_web_searches"]
    return config.get("min_grounding_citations", 1)


def refuse_ungrounded(result: GroundedResult, config: dict, date_str: str) -> None:
    """Raise when the web search returned no real page, because the draft is then written from
    the model's memory. A citation with a title is the proof every provider gives; the number of
    searches is not, because providers search at very different rates.

    A missing date or a tell-tale phrase only logs a warning.
    """
    minimum = _min_citations(config)
    if minimum <= 0:
        return
    day = friendly_date(date_str)
    citations = result.citations or []
    if not citations:
        raise RuntimeError(
            f"Search returned zero citations for {day} on provider={result.provider!r} — the model "
            f"likely did not call the web_search tool at all. Refusing to publish. "
            f"(Set min_grounding_citations=0 in config to disable this check.)"
        )
    real = sum(1 for c in citations if str(c.get("title") or "").strip())
    if real < minimum:
        raise RuntimeError(
            f"Only {real}/{len(citations)} search citations contained real web content (need "
            f"≥{minimum}) for {day} on provider={result.provider!r}. Refusing to publish an "
            f"ungrounded episode."
        )
    log.info(f"Grounding check passed: {real} of {len(citations)} citations are real pages")

    script = result.text.lower()
    if date_str not in script and date_str.replace("-", " ") not in script:
        log.warning(f"Script for {day} does not mention the episode date ({date_str})")
    tell = next((t for t in _HALLUCINATION_TELLS if t in script), None)
    if tell:
        log.warning(f"Script for {day} contains {tell!r}: it may rely on training data. Look at it.")


# The model describing its own work instead of speaking. krepis already keeps only the text after
# the last search, so this is a second net and must rather miss a line than drop spoken copy.
_META_PREAMBLE_LINE_PATTERNS = [
    # First person plus a process verb: "Let me search for…". "Let's start with the numbers" does not match.
    re.compile(
        r"^\s*(I'll|I will|I need to|I need more|I'm going to|I am going to|Let me|Let's|Now let me|First,?\s+let me)\b"
        r".{0,40}\b(search|searching|gather|gathering|compile|compiling|research(ing)?|look(ing)?\s+up|fetch|pull(ing)?|find\b|the segment|the coverage|the briefing|enough info|more info|the latest|fresh info)",
        re.IGNORECASE,
    ),
    # A bare acknowledgement, only with its punctuation: "Great," but not "Great news…".
    re.compile(r"^\s*(Great|Sure|Okay|OK|Alright|Got it|Perfect|Excellent)[,.!:]\s", re.IGNORECASE),
    # "Here's the briefing". Not "Here's the update on…", which is plausible copy.
    re.compile(r"^\s*Here(\s+is|'s)\s+(your|the|today's)\s+(edition|briefing|episode|segment)\b", re.IGNORECASE),
    # A line that leads with a search verb and a freshness noun: "Searching for the latest news".
    re.compile(r"^\s*(I\s+)?(gather|gathering|search(ing)?\s+for|look(ing)?\s+up|fetch|pull(ing)?\s+up)\b.{0,40}\b(fresh|latest|current|recent|information|news|data|info|updates?|developments?)\b", re.IGNORECASE),
    # "I now have enough…".
    re.compile(r"\bnow\s+have\s+(enough|comprehensive|sufficient|solid)\b", re.IGNORECASE),
    # The model reporting its own search results. Mid-sentence mentions are news copy.
    re.compile(r"^\s*(the\s+)?search\s+results?\s+(show|indicate|reveal|confirm|suggest|point\s+to)\b", re.IGNORECASE),
    # "Based on my searches…".
    re.compile(r"^\s*(Based on|According to|Looking at|From|Drawing on)\b.{0,40}\bsearch(es|ing)?\b", re.IGNORECASE),
    # A line that leads with "compile the segment" or the like.
    re.compile(r"^\s*(I\s+)?(craft|crafting|compile|compiling|prepare|preparing|put\s+together)\b.{0,40}\b(segment|briefing|episode)\b", re.IGNORECASE),
    # "I need more recent information".
    re.compile(r"\bneed\s+(more|additional|fresher?|the\s+latest)\b.{0,30}\b(current|recent|up-to-date|information|data|coverage|news)\b", re.IGNORECASE),
]


def scrub_preamble(script: str, opener: str) -> str:
    """Drop what the model wrote before the episode's opening line. Without that line in the first
    800 characters, drop the leading paragraphs that match a pattern above."""
    if not script:
        return script
    idx = script[:800].find(opener)
    if idx > 0:
        log.warning(f"Scrubbing {idx} chars of preamble before opener: {script[:idx][:160]!r}")
        return script[idx:].lstrip()

    paragraphs = script.split("\n\n")
    while paragraphs:
        first = paragraphs[0].strip()
        if first and not any(p.search(first.split("\n", 1)[0]) for p in _META_PREAMBLE_LINE_PATTERNS):
            break
        if first:
            log.warning(f"Scrubbing meta-preamble paragraph: {first[:160]!r}")
        paragraphs.pop(0)

    scrubbed = "\n\n".join(paragraphs).strip()
    if not scrubbed:
        log.warning(f"Scrub would empty the script, so it stays as it was: {script[:160]!r}")
        return script
    return scrubbed
