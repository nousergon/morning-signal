"""News collected beforehand: a digest in S3 that goes into the user message.

Off unless ``news_context.enabled`` is set. The digest is a head start, not a replacement: the
message still asks for a web search per segment, because a model told to skip those topics skipped
every search. For a provider without web search it is the only source.

A digest that is missing, malformed, empty or of another day stops the episode, unless
``news_context.required`` is false. The file::

    {
      "schema_version": 1,
      "date": "YYYY-MM-DD",
      "sections": {
        "any name": [{"title": "...", "ticker": "...", "source": "...", "published": "...", "excerpt": "..."}]
      }
    }

Only ``title`` is needed. Section names become headings.
"""

from __future__ import annotations

import json
import logging

from morning_signal import aws as _aws

log = logging.getLogger("morning-signal")

DEFAULT_S3_KEY = "data/news_digest_daily/latest.json"


def _format_item(item: dict) -> str | None:
    """One line of the digest, or ``None`` for an item without a title."""
    if not isinstance(item, dict):
        return None
    title = (item.get("title") or "").strip()
    if not title:
        return None

    ticker = (item.get("ticker") or "").strip()
    source = (item.get("source") or "").strip()
    published = (item.get("published") or "").strip()
    excerpt = (item.get("excerpt") or "").strip()

    prefix = f"[{ticker}] " if ticker else ""

    attribution_parts = [p for p in (source, published) if p]
    attribution = f" ({', '.join(attribution_parts)})" if attribution_parts else ""

    tail = f" — {excerpt}" if excerpt else ""
    return f"- {prefix}{title}{attribution}{tail}"


def _format_digest(digest: dict) -> str:
    """The digest as text for the message; ``""`` without a usable item."""
    sections = digest.get("sections")
    if not isinstance(sections, dict):
        log.warning(
            "news_context: digest has no usable 'sections' mapping; "
            "skipping news context"
        )
        return ""

    blocks: list[str] = []
    for name, items in sections.items():
        if not isinstance(items, list):
            continue
        bullets = [b for b in (_format_item(it) for it in items) if b]
        if not bullets:
            continue  # skip empty sections
        heading = name.replace("_", " ").strip().title() or name
        blocks.append(f"## {heading}\n" + "\n".join(bullets))

    if not blocks:
        return ""

    header = (
        "PRE-FETCHED NEWS — SUPPLEMENTARY STARTING REFERENCE ONLY. The "
        "items below are a partial, possibly-stale head-start for SOME "
        "topics. They do NOT replace web search. You MUST still run web "
        "search for EVERY segment in the system prompt — to confirm, "
        "update, and fill gaps. This digest covers only a subset of "
        "segments (e.g. it does NOT include the political / Truth Social / "
        "MAGA pulse segments — those are absent here and MUST be "
        "web-searched). Treat these items as leads to verify, never as the "
        "final word:"
    )
    footer = (
        "Reminder: the items above are supplementary leads only. Run web "
        "search for every segment, including the ones listed above, and "
        "always prefer fresh web-search results over a pre-fetched item "
        "when they conflict."
    )
    return f"{header}\n\n" + "\n\n".join(blocks) + f"\n\n{footer}"


def load_news_context(config: dict, run_date: str | None = None) -> str:
    """The news block for the message, or ``""`` when the feature is off.

    :raises RuntimeError: the digest is required and not usable for ``run_date``.
    """
    news_cfg = config.get("news_context") or {}
    if not news_cfg.get("enabled"):
        return ""

    required = news_cfg.get("required", True)

    def _fail(msg: str) -> str:
        if required:
            raise RuntimeError(
                f"news_context required but {msg} — refusing to generate a "
                f"pod from a soft-failed news digest (set "
                f"news_context.required: false to fall back to web search)"
            )
        log.warning(
            f"news_context: {msg}; proceeding with web search only"
        )
        return ""

    bucket = news_cfg.get("s3_bucket")
    if not bucket:
        return _fail("news_context.s3_bucket is unset")
    key = news_cfg.get("s3_key", DEFAULT_S3_KEY)

    try:
        s3 = _aws._aws_client("s3", region_name=config.get("s3_region"))
        resp = s3.get_object(Bucket=bucket, Key=key)
        body = resp["Body"].read().decode("utf-8")
        digest = json.loads(body)
    except Exception as e:  # noqa: BLE001 — posture decided by _fail (required?)
        return _fail(
            f"could not load digest from s3://{bucket}/{key} "
            f"({type(e).__name__}: {e})"
        )

    if not isinstance(digest, dict):
        return _fail(f"digest at s3://{bucket}/{key} is not a JSON object")

    # Yesterday's file is still there when today's collection failed.
    if run_date is not None:
        digest_date = digest.get("date")
        if digest_date != run_date:
            return _fail(
                f"digest at s3://{bucket}/{key} is stale "
                f"(digest date={digest_date!r}, run date={run_date!r})"
            )

    block = _format_digest(digest)
    if not block:
        return _fail(
            f"digest at s3://{bucket}/{key} has no usable items (empty)"
        )

    log.info(
        f"news_context: injected pre-fetched news from s3://{bucket}/{key}"
    )
    return block
