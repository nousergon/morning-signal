"""One run, one episode: what is due, making it, and publishing it once."""

from __future__ import annotations

import json
import logging
import os
import sys
import tempfile
import time
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable
from zoneinfo import ZoneInfo

import boto3
import imageio_ffmpeg
from rich.console import Console
from rich.progress import Progress, SpinnerColumn, TextColumn, TimeElapsedColumn

from morning_signal import archive as _archive
from morning_signal import aws as _aws
from morning_signal import config as _config
from morning_signal import models, problems
from morning_signal.config import load_prompt
from morning_signal.feed import shown_episodes
from morning_signal.publish import publish_to_s3
from morning_signal.request import is_non_trading_day
from morning_signal.schedule_override import load_schedule_override, record_applied
from morning_signal.script import generate_script
from morning_signal.tts import synthesize
from morning_signal.watchdog import check_feed_delivers

log = logging.getLogger("morning-signal")

# When each edition is made, by the Pacific clock.
GENERATE_SLOT_HOUR = {"am": 5, "pm": 17}
_PACIFIC = "America/Los_Angeles"

# Shared with the log handler, so that log lines and the spinner do not overwrite each other.
CONSOLE = Console()


def _episode_stem(date_str: str, edition: str) -> str:
    """Filename stem for an episode: '2026-05-14-am' or '2026-05-14-pm'."""
    return f"{date_str}-{edition}"


def save_script(script: str, date_str: str, edition: str) -> Path:
    """Keep the paid script beside the episode's own one, which only :func:`_store_episode` replaces."""
    _config.SCRIPTS_DIR.mkdir(parents=True, exist_ok=True)
    path = _staged(_config.SCRIPTS_DIR / f"{_episode_stem(date_str, edition)}.md")
    path.write_text(script)
    log.info(f"Script: {path.name}")
    return path


def _derive_title(schedule_entry: dict | None) -> str | None:
    """The title of an episode devoted to a scheduled topic. ``None``: the feed's usual title."""
    if schedule_entry and schedule_entry.get("mode") == "override":
        return f"Morning Signal — {schedule_entry['topic']}"
    return None


def _meta_path(date_str: str, edition: str) -> Path:
    return _config.EPISODES_DIR / f"{_episode_stem(date_str, edition)}.json"


def _write_meta(path: Path, meta: dict) -> None:
    """Write episode metadata atomically: a crash leaves the old file or the new one."""
    tmp = path.with_name(f".{path.name}.tmp")
    tmp.write_text(json.dumps(meta, indent=2))
    os.replace(tmp, path)


def save_metadata(
    date_str: str, edition: str, script_path: Path, audio_path: Path | None,
    title: str | None = None, staged: bool = False,
) -> None:
    """Record a GENERATED episode. Publication is recorded separately.

    ``published_at`` starts as None and is set only by :func:`mark_published`
    after the subscribed feed is verified to carry the episode. Local audio is not delivery.
    ``staged``: both files still wait beside their final names.
    """
    meta = {
        "date": date_str,
        "edition": edition,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "script_file": str(script_path),
        "audio_file": str(audio_path) if audio_path else None,
        "title": title,
        "published_at": None,
        **({"staged": True} if staged else {}),
    }
    _write_meta(_meta_path(date_str, edition), meta)


def _store_episode(date_str: str, edition: str, audio: Path | None, title: str | None) -> Path | None:
    """Put the script of :func:`save_script` and its finished audio in place together; return the audio's path.

    The metadata file is the one commit: it is replaced in a single step, once both new files are
    complete beside the old ones. A crash before it leaves the old episode as it was; after it, the
    next run finishes the moves (:func:`_finish_storing`). No reader sees old and new mixed.
    """
    stem = _episode_stem(date_str, edition)
    stored_script, stored_audio = _config.SCRIPTS_DIR / f"{stem}.md", None
    if audio:
        stored_audio = _config.EPISODES_DIR / f"{stem}.mp3"
        os.replace(audio, _staged(stored_audio))
    save_metadata(date_str, edition, stored_script, stored_audio, title=title, staged=True)
    _finish_storing()
    return stored_audio


def _staged(path: Path) -> Path:
    return path.with_name(f"{path.name}.new")


def _finish_storing() -> None:
    """Move the files of every committed episode into place. Safe to repeat; each run starts with it."""
    for path in _config.EPISODES_DIR.glob("*.json"):
        meta = _read_meta(*path.stem.rsplit("-", 1)) if "-" in path.stem else None
        if not meta or not meta.pop("staged", False):
            continue
        for folder, key in ((_config.EPISODES_DIR, "audio_file"), (_config.SCRIPTS_DIR, "script_file")):
            if meta[key]:
                stored = folder / Path(meta[key]).name
                if _staged(stored).exists():
                    os.replace(_staged(stored), stored)
        _write_meta(path, meta)


def _waiting_episodes(config: dict, date_str: str, edition: str) -> list[tuple[str, str]]:
    """Every episode that is made but not published: this run's first, then the others in the feed."""
    others = [tuple(path.stem.rsplit("-", 1)) for path in shown_episodes(config, _config.EPISODES_DIR)[0]
              if "-" in path.stem]
    own = (date_str, edition)
    return [e for e in [own, *(o for o in others if o != own)] if _episode_state(*e) == "generated"]


def _read_meta(date_str: str, edition: str) -> dict | None:
    meta_path = _meta_path(date_str, edition)
    if not meta_path.exists():
        return None
    try:
        meta = json.loads(meta_path.read_text())
    except (json.JSONDecodeError, OSError):
        return None
    return meta if isinstance(meta, dict) else None


def _local_audio(meta: dict) -> Path:
    """The episode's audio in the current folder. The recorded path is where it was made."""
    return _config.EPISODES_DIR / Path(meta["audio_file"]).name


def _episode_state(date_str: str, edition: str) -> str:
    """``absent`` | ``generated`` (audio on disk, delivery unverified) | ``published``.

    Metadata written before ``published_at`` existed has no such key; those
    episodes went out under the old flow and stay ``published``, so the back
    catalogue is never re-published. A pending episode whose audio file is
    gone is ``absent``: there is nothing to resume from.
    """
    meta = _read_meta(date_str, edition)
    if not meta or not meta.get("audio_file"):
        return "absent"
    if "published_at" not in meta or meta.get("published_at"):
        return "published"
    return "generated" if _local_audio(meta).is_file() else "absent"


def mark_published(config: dict, date_str: str, edition: str, enclosure_url: str) -> None:
    """Set the delivery checkpoint, after verification only: in the archive first, then here."""
    meta = _read_meta(date_str, edition)
    if meta is None:
        return
    meta["published_at"] = datetime.now(timezone.utc).isoformat()
    meta["published_enclosure"] = enclosure_url
    _archive.keep(config, _episode_stem(date_str, edition), meta)
    _write_meta(_meta_path(date_str, edition), meta)


def verify_publication(config: dict, date_str: str, edition: str) -> str:
    """Raise unless the published feed carries this episode; return the enclosure URL."""
    return check_feed_delivers(config, date_str, edition)


def day_off(config: dict, date_str: str, edition: str, schedule_entry: dict | None, force: bool = False) -> str | None:
    """Why no episode is expected, or ``None``.

    ``force`` is an operator who wants one on a skipped day. It does not bring back the evening
    edition of a day without trading: that day's one episode is the longer morning one.
    """
    if not force and date_str in _config.parse_skip_dates(config):
        return "the date is in config skip_dates"
    if not force and schedule_entry and schedule_entry["mode"] == "skip":
        return "the schedule manifest skips it"
    if edition == "pm" and is_non_trading_day(date_str):
        return "non-trading day, whose only episode is the morning one"
    return None


def _pacific_now() -> datetime:
    """Date and edition both come from this clock. A UTC one is already on the next day when the
    evening edition is made."""
    return datetime.now(ZoneInfo(_PACIFIC))


def _default_edition() -> str:
    return "am" if _pacific_now().hour < 12 else "pm"


def _default_date() -> str:
    return _pacific_now().strftime("%Y-%m-%d")


def hours_since_generate_slot(edition: str) -> float:
    """Hours since today's slot for this edition, negative before it. The watchdog uses it to
    tell a check at an odd hour from a missing episode."""
    now = _pacific_now()
    slot = now.replace(hour=GENERATE_SLOT_HOUR[edition], minute=0, second=0, microsecond=0)
    return (now - slot).total_seconds() / 3600.0


def _dry_run_report(config: dict, date: str, edition: str) -> None:
    """Log what a run would use, without calling anything."""
    def show(name: str, value: object) -> None:
        log.info(f"  {name + ':':<18} {value}")

    log.info(f"DRY RUN — would generate {edition.upper()} edition for {date}")
    model = models.declared_llm_spec(config)
    show("Model", f"{model.provider}:{model.model}")
    show("S3 bucket", config.get("s3_bucket"))
    show("Feed base URL", config.get("base_url"))
    tts = config.get("tts", {})
    engine = tts.get("engine", "polly")
    voice = tts.get("google_voice") if engine == "google" else f"{tts.get('polly_voice')}/{tts.get('polly_engine')}"
    show("TTS", f"{engine} · {voice} · {tts.get('speed')}x")
    show("ffmpeg", f"{imageio_ffmpeg.get_ffmpeg_version()} at {imageio_ffmpeg.get_ffmpeg_exe()}")  # raises when none runs
    show("AWS creds", "found" if boto3.Session().get_credentials() else "NOT FOUND")
    show("Output dir", _config.EPISODES_DIR)
    show("Prompts", f"weekday {len(load_prompt())} chars, weekend {len(load_prompt(weekend=True))} chars")
    day_off = is_non_trading_day(date)
    show("Trading day check", f"{date} → {'NON-TRADING (weekend/holiday)' if day_off else 'trading day'}")
    if day_off and edition == "pm":
        log.info("  ↳ PM edition would be skipped (weekend AM ships the deeper edition).")
    log.info("Dry run complete — no API calls made, no files written.")


def main(date: str | None = None, edition: str | None = None, **flags: bool) -> None:
    """Make and publish one episode, by default today's current edition. ``flags``: see :func:`_run`.

    Exits with :data:`problems.EXIT_PROBLEMS` when the run finished but reported a problem.
    """
    problems.clear()
    config = _aws.load_config()
    _run(config, date or _default_date(), edition or _default_edition(), **flags)
    if problems.reported:
        sys.exit(problems.EXIT_PROBLEMS)


def _run(
    config: dict,
    date: str,
    edition: str,
    *,
    script_only: bool = False,
    no_publish: bool = False,
    publish_only: bool = False,
    force: bool = False,
    dry_run: bool = False,
) -> None:
    if dry_run:
        _dry_run_report(config, date, edition)
        return
    _config.EPISODES_DIR.mkdir(parents=True, exist_ok=True)
    _config.SCRIPTS_DIR.mkdir(parents=True, exist_ok=True)
    _finish_storing()  # what a run that was interrupted has left

    if (config.get("schedule") or {}).get("enabled") and _config.parse_skip_dates(config):
        problems.report(
            "config `skip_dates` is not empty while the schedule manifest is also active. A date "
            "left there skips an episode that the manifest expects."
        )
    schedule_entry = None
    if not publish_only:
        schedule_entry = load_schedule_override(config, date, edition)
        reason = day_off(config, date, edition, schedule_entry, force)
        if reason:
            log.info(f"Skipping {edition} edition for {date}: {reason} (--force overrides a skipped date).")
            if schedule_entry and schedule_entry["mode"] == "skip":
                record_applied(config, date, edition, schedule_entry)
            return
        if schedule_entry and schedule_entry["mode"] == "skip":
            log.info(f"--force overrides the scheduled skip for {date}: regular programming.")
            schedule_entry = None

    publishes = not (script_only or no_publish)
    if publishes:
        _archive.restore(config)
    # Only a verified delivery counts as done. An episode that was made but not delivered is
    # published from its existing audio, without paying for script and voice again.
    state = "absent" if (publish_only or force) else _episode_state(date, edition)
    if state == "published" or (state == "generated" and not publishes):
        log.info(f"Episode {date}-{edition} already exists; skipping (use --force to regenerate).")
        if publishes:
            verify_publication(config, date, edition)  # the feed may have lost it since
        return
    if state == "generated":
        log.info(f"Episode {date}-{edition} was made but never verified as delivered; publishing it now.")

    started = time.monotonic()
    try:
        with _progress() as step:
            if not publish_only and state != "generated":
                _make(config, date, edition, schedule_entry, script_only, step)
            if publishes:
                _publish(config, date, edition, publish_only, force, step)
    except BaseException as exc:
        log.error(f"FAILED: {type(exc).__name__}: {exc}")
        raise
    log.info(f"Done in {time.monotonic() - started:.0f}s.")

    if not script_only and not publish_only:
        _report_short_script(config, date, edition)


def _make(
    config: dict, date: str, edition: str, schedule_entry: dict | None, script_only: bool, step: Callable[[str], None]
) -> None:
    step("Generating script")
    script = generate_script(config, date, edition, schedule_entry=schedule_entry)
    script_path = save_script(script, date, edition)
    title = _derive_title(schedule_entry)
    if not script_only:
        step("Synthesizing audio")
        with tempfile.TemporaryDirectory(dir=_config.EPISODES_DIR, prefix=".making-") as making:
            audio = Path(making) / f"{_episode_stem(date, edition)}.mp3"
            synthesize(script, audio, config)
            _store_episode(date, edition, audio, title)
    elif _episode_state(date, edition) == "absent":
        _store_episode(date, edition, None, title)
    else:
        log.info(f"The episode keeps its own script; the new one is {script_path}.")


def _publish(
    config: dict, date: str, edition: str, publish_only: bool, force: bool, step: Callable[[str], None]
) -> None:
    """Publish every episode that waits, not only this run's: one whose publish failed must not
    stop the later days. An episode counts as published once the feed delivers it; until then the
    next run publishes it again."""
    step("Publishing to S3")
    own = (date, edition)
    _archive.restore(config)  # another machine may have published while this one worked
    waiting = _waiting_episodes(config, *own)
    publish_to_s3(
        config,
        fresh_uploads={f"{_episode_stem(*e)}.mp3" for e in waiting},
        allow_loss=publish_only and force,
    )
    step("Verifying feed delivery")
    for episode in waiting:
        mark_published(config, *episode, verify_publication(config, *episode))
    if publish_only and own not in waiting and not day_off(config, *own, load_schedule_override(config, *own)):
        verify_publication(config, *own)
    _archive.keep_rest(config)


def _report_short_script(config: dict, date_str: str, edition: str) -> None:
    """An episode made before the floor was raised, or by hand, never met the check in ``generate_script``."""
    script = _config.SCRIPTS_DIR / f"{_episode_stem(date_str, edition)}.md"
    floor = _config.resolve_min_script_words(config, "weekend" if is_non_trading_day(date_str) else edition)
    if script.exists() and (words := len(script.read_text().split())) < floor:
        problems.report(
            f"SHORT: the script of {script.stem} has {words} words, below the {floor}-word floor "
            f"(min_script_words). The episode came out anyway; check it."
        )


@contextmanager
def _progress() -> Iterator[Callable[[str], None]]:
    """A spinner that names the current step. Nothing is shown outside a terminal."""
    columns = (SpinnerColumn(), TextColumn("[bold blue]{task.description}"), TimeElapsedColumn())
    with Progress(*columns, console=CONSOLE, disable=not sys.stdout.isatty()) as bar:
        task = bar.add_task("Starting", total=None)
        yield lambda text: bar.update(task, description=text)
