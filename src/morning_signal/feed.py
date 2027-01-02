"""
RSS feed generator for Morning Signal.

Produces an Apple Podcasts / iTunes-compatible RSS feed from episode metadata.
"""

import json
import re
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from email.utils import format_datetime
from pathlib import Path

from morning_signal import config as _config


def _has_audio(metadata: Path) -> bool:
    try:
        return bool(json.loads(metadata.read_text()).get("audio_file"))
    except (ValueError, OSError, AttributeError):
        return True  # damaged: it keeps its place, so that its loss is seen


def is_sound_of(stem: str, name: str) -> bool:
    """The TypeScript version puts 16 digits of the content's hash behind the episode's name."""
    return bool(re.fullmatch(re.escape(stem) + r"(-[0-9a-f]{16})?\.mp3", name))


def shown_episodes(config: dict, episodes_dir: Path) -> tuple[list[Path], str]:
    """The metadata files the feed shows, newest first, and the oldest name its limit keeps.
    A script without audio is no episode, so it takes no place."""
    files = [f for f in sorted(episodes_dir.glob("*.json"), reverse=True) if _has_audio(f)]
    limit = config.get("feed_max_episodes", 90)
    kept = files[:limit]
    return kept, kept[-1].stem if kept and len(files) > limit else ""


_NUMBER = re.compile(r"\d+(:\d\d)*")


def _texts(item: ET.Element) -> dict[str, str]:
    """Every text and attribute of a feed item, whatever fields it has. Of a URL only the file name:
    the rest is configuration."""
    texts: dict[str, str] = {}
    for element in item.iter():
        for attribute, text in [("", element.text), *element.items()]:
            field = f"{element.tag.rsplit('}', 1)[-1]} {attribute}".strip()
            while field in texts:
                field += "+"
            text = (text or "").strip()
            texts[field] = text.rsplit("/", 1)[-1] if re.fullmatch(r"https?://\S+", text) else text
    return texts


def _sizes(new: str, live: str) -> tuple[int, int]:
    """Both as numbers (a time in seconds) if both are numbers, else their lengths."""
    if _NUMBER.fullmatch(new) and _NUMBER.fullmatch(live):
        new_size, live_size = (
            sum(int(part) * 60**power for power, part in enumerate(reversed(text.split(":")))) for text in (new, live)
        )
        return new_size, live_size
    return len(new), len(live)


def feed_losses(config: dict, episodes_dir: Path, live: bytes, new: str, fresh: set[str]) -> list[str]:
    """What readers of the ``live`` feed would lose with ``new``: each episode, and each field of one, that is
    missing or smaller. A file that is lost or cut off only ever makes something missing or smaller.

    No loss: an episode the feed's own limit drops, and a smaller field of an episode in ``fresh``, which
    waits for its publication. A higher ``tts.speed``, or a version that writes a field shorter, does count: it changes every
    episode, so somebody confirms it once.
    """
    def items(xml) -> dict[str, dict[str, str]]:
        found = map(_texts, ET.fromstring(xml).iter("item"))
        return {texts.get("guid", "an item without guid"): texts for texts in found}

    after, losses = items(new), []
    oldest = shown_episodes(config, episodes_dir)[1]
    for name, texts in items(live).items():
        if Path(name).stem < oldest:
            continue
        if name not in after:
            losses.append(f"{name}: missing")
            continue
        for field, text in texts.items():
            size, live_size = _sizes(after[name].get(field, ""), text)
            if size < live_size and (name not in fresh or not size):
                losses.append(f"{name}: {field} {size} of {live_size}")
    return losses


def generate_feed(
    config: dict,
    episodes_dir: Path,
    base_url: str,
) -> str:
    """
    Build an RSS XML feed from episode metadata files.

    Args:
        config: Parsed config.yaml
        episodes_dir: Path to local episodes/ directory containing .json metadata
        base_url: Public URL where files are served

    Returns:
        RSS XML string
    """
    pc = config["podcast"]
    prefix = config.get("s3_prefix", "").strip("/")
    if prefix:
        prefix += "/"

    def url(path: str) -> str:
        return f"{base_url.rstrip('/')}/{prefix}{path}"

    # ── Build RSS skeleton ──────────────────────────────────────────────

    ITUNES_NS = "http://www.itunes.com/dtds/podcast-1.0.dtd"
    CONTENT_NS = "http://purl.org/rss/1.0/modules/content/"

    # Register namespaces so they appear once at the root when children use them.
    # Do NOT also pass xmlns:* as explicit attributes — that produces a duplicate
    # xmlns:itunes declaration that strict parsers (Apple Podcasts) reject.
    ET.register_namespace("itunes", ITUNES_NS)
    ET.register_namespace("content", CONTENT_NS)

    rss = ET.Element("rss", {"version": "2.0"})
    channel = ET.SubElement(rss, "channel")

    # Channel metadata
    _add(channel, "title", pc["title"])
    _add(channel, "description", pc["description"])
    _add(channel, "language", pc.get("language", "en-us"))
    _add(channel, "link", base_url)
    _add(channel, "generator", "Morning Signal")
    _add(channel, "lastBuildDate", format_datetime(datetime.now(timezone.utc)))

    # iTunes-specific tags
    _add(channel, f"{{{ITUNES_NS}}}author", pc.get("author", ""))
    _add(channel, f"{{{ITUNES_NS}}}summary", pc["description"])
    _add(channel, f"{{{ITUNES_NS}}}explicit", "no" if not pc.get("explicit") else "yes")

    if pc.get("email"):
        owner = ET.SubElement(channel, f"{{{ITUNES_NS}}}owner")
        _add(owner, f"{{{ITUNES_NS}}}email", pc["email"])
        _add(owner, f"{{{ITUNES_NS}}}name", pc.get("author", ""))

    # Category
    cat = ET.SubElement(channel, f"{{{ITUNES_NS}}}category", {"text": pc.get("category", "Business")})
    if pc.get("subcategory"):
        ET.SubElement(cat, f"{{{ITUNES_NS}}}category", {"text": pc["subcategory"]})

    # Artwork
    artwork_file = pc.get("artwork", "artwork.jpg")
    ET.SubElement(channel, f"{{{ITUNES_NS}}}image", {"href": url(artwork_file)})
    image = ET.SubElement(channel, "image")
    _add(image, "url", url(artwork_file))
    _add(image, "title", pc["title"])
    _add(image, "link", base_url)

    # ── Add episodes ────────────────────────────────────────────────────

    for mf in shown_episodes(config, episodes_dir)[0]:
        try:
            meta = json.loads(mf.read_text())
        except (ValueError, OSError):  # not JSON, or not even text
            continue

        if not meta.get("audio_file"):
            continue

        date_str = meta["date"]
        # By name: the recorded paths are where the episode was made, and its
        # directory may have moved, or be unreadable, since.
        audio_filename = Path(meta["audio_file"]).name
        script_path = _config.SCRIPTS_DIR / Path(meta.get("script_file") or f"{mf.stem}.md").name

        # Read script for show notes if available
        description = f"Morning Signal briefing for {date_str}."
        raw = ""
        if script_path.exists():
            # A script cut off inside a character must not stop the feed before feed_losses can name it.
            raw = script_path.read_text(errors="replace")
            # Truncate for description — first ~500 chars
            description = raw[:500].rsplit(" ", 1)[0] + "..." if len(raw) > 500 else raw

        # Parse generation time
        gen_time = meta.get("generated_at", "")
        try:
            pub_date = datetime.fromisoformat(gen_time)
        except ValueError:
            pub_date = datetime.strptime(date_str, "%Y-%m-%d").replace(
                hour=5, tzinfo=timezone.utc
            )

        # File size (try local, fallback to 0)
        audio_local = episodes_dir / audio_filename
        file_size = audio_local.stat().st_size if audio_local.exists() else 0

        # Duration estimate: ~150 words/min spoken, divided by the TTS speed
        # multiplier (ffmpeg atempo compresses the audio). Without this divisor
        # podcast apps show 1.5x the real playback length.
        duration_secs = 0
        if raw:
            word_count = len(raw.split())
            speed = float(config.get("tts", {}).get("speed", 1.0)) or 1.0
            duration_secs = int(word_count / 150 * 60 / speed)

        # Build <item>. Back-catalog episodes have no `edition` field; new
        # AM/PM episodes get the edition suffix in the displayed title.
        # A schedule-override "custom episode" carries its own derived
        # title in metadata (episode._derive_title) — regular programming
        # has no `title` field and falls back to the date-stamped default.
        edition = meta.get("edition")
        title_date = f"{date_str} {edition.upper()}" if edition else date_str
        item = ET.SubElement(channel, "item")
        _add(item, "title", meta.get("title") or f"Morning Signal — {title_date}")
        _add(item, "description", description)
        _add(item, "pubDate", format_datetime(pub_date))
        _add(item, "guid", url(f"episodes/{audio_filename}"))

        ET.SubElement(item, "enclosure", {
            "url": url(f"episodes/{audio_filename}"),
            "length": str(file_size),
            "type": "audio/mpeg",
        })

        _add(item, f"{{{ITUNES_NS}}}summary", description)
        _add(item, f"{{{ITUNES_NS}}}explicit", "no")
        _add(item, f"{{{ITUNES_NS}}}episodeType", "full")

        if duration_secs:
            mins, secs = divmod(duration_secs, 60)
            hours, mins = divmod(mins, 60)
            _add(item, f"{{{ITUNES_NS}}}duration", f"{hours:02d}:{mins:02d}:{secs:02d}")

    # ── Serialize ───────────────────────────────────────────────────────

    tree = ET.ElementTree(rss)
    ET.indent(tree, space="  ")

    # Write to string
    from io import BytesIO
    buf = BytesIO()
    tree.write(buf, encoding="utf-8", xml_declaration=True)
    return buf.getvalue().decode("utf-8")


def _add(parent: ET.Element, tag: str, text: str) -> ET.Element:
    """Helper to add a text sub-element."""
    el = ET.SubElement(parent, tag)
    el.text = text
    return el
