"""Episode orchestrator: main() + dedup + edition helpers + metadata."""

from __future__ import annotations

import argparse
import json
import logging
import os
import tempfile
from datetime import datetime, timezone
from pathlib import Path

from morning_signal import archive as _archive
from morning_signal import aws as _aws
from morning_signal import config as _config
from morning_signal.alone import alone
from morning_signal.claude import generate_script
from morning_signal.feed import shown_episodes
from morning_signal.notify import make_doctor, notify_success
from morning_signal.schedule_override import load_schedule_override, record_applied
from morning_signal.publish import publish_to_s3
from morning_signal.tts import synthesize
from morning_signal.watchdog import check_feed_delivers, feed_key

log = logging.getLogger("morning-signal")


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
    """Episode title override for a schedule-driven "custom episode".

    ``None`` for regular programming — ``feed.py`` falls back to the
    default ``"Morning Signal — {date} {EDITION}"`` title in that case.
    Only ``override`` entries (the episode REPLACES regular programming
    with the scheduled deep-dive topic) get a derived title; ``extend``
    entries still air the regular lineup plus one extra segment, so they
    keep the default title. Deterministic — built directly from the
    operator-entered ``topic`` field (the custom prompt itself), not an
    extra LLM call reinterpreting it.
    """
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
    after the subscribed feed is verified to carry the episode
    (alpha-engine-config-I12901). Local audio is not delivery.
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


def _existing_episode(date_str: str, edition: str) -> bool:
    """True if this (date, edition) was generated AND its delivery verified."""
    return _episode_state(date_str, edition) == "published"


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


def _is_day_off(config: dict, date_str: str, edition: str) -> bool:
    """Whether no episode is expected: a skip date, a scheduled skip, or an evening without trading."""
    if date_str in _config.parse_skip_dates(config) or (edition == "pm" and is_non_trading_day(date_str)):
        return True
    entry = load_schedule_override(config, date_str, edition, alert_on_failure=False)
    return bool(entry and entry["mode"] == "skip")


def _default_edition() -> str:
    """Default edition by Pacific clock: 'am' if PT hour < 12, else 'pm'.

    Must use Pacific time explicitly — system clocks may be UTC, so
    datetime.now().hour at the 5 PM PT firing (= 0/1 UTC) would wrongly
    return 'am'. zoneinfo ships with Python 3.9+ and resolves DST
    automatically against the tzdata package.
    """
    from zoneinfo import ZoneInfo
    return "am" if datetime.now(ZoneInfo("America/Los_Angeles")).hour < 12 else "pm"


def _default_date() -> str:
    """Default episode date by Pacific clock ('YYYY-MM-DD').

    Must use Pacific time for the SAME reason as `_default_edition` — the
    box clock is UTC, so a 5 PM PT firing has already rolled to the next
    UTC calendar day. Stamping the date in UTC (naive `datetime.now()`)
    mis-assigns the Friday-evening PM to Saturday (skipped as a
    non-trading day) and the Sunday-evening PM to Monday (wrongly
    shipped). Deriving date AND edition from the same Pacific `now`
    keeps an edition on the calendar day it actually airs: PM ships
    Mon-Fri evenings, skips Sat/Sun.
    """
    from zoneinfo import ZoneInfo
    return datetime.now(ZoneInfo("America/Los_Angeles")).strftime("%Y-%m-%d")


# Nominal Pacific-clock generate slot per edition (README: AM 05:00 PT is the
# production timer; PM 17:00 PT is the documented-but-currently-unused second
# edition). Mirrors the boundary `_default_edition` uses (noon PT).
GENERATE_SLOT_HOUR = {"am": 5, "pm": 17}


def hours_since_generate_slot(edition: str) -> float:
    """Pacific-clock hours elapsed since today's expected generate slot for `edition`.

    Negative when the slot hasn't happened yet today. Lets a caller (the
    watchdog) recognize invocations far outside the intended "shortly after
    generate" check window — e.g. a systemd timer re-armed by an unrelated
    infra reinstall hours later — instead of treating an old but genuinely
    fresh-so-far episode as evidence of staleness.
    """
    from zoneinfo import ZoneInfo
    now = datetime.now(ZoneInfo("America/Los_Angeles"))
    slot = now.replace(hour=GENERATE_SLOT_HOUR[edition], minute=0, second=0, microsecond=0)
    return (now - slot).total_seconds() / 3600.0


# Convenience re-exports so tests + downstream code can use
# `from morning_signal import episode as ge; ge._chunk_text(...)` etc.
# This mirrors the pre-refactor single-module surface. Listed in
# ``__all__`` so static analyzers (CodeQL's py/unused-import, etc.)
# treat them as intentional re-exports rather than dead imports.
from morning_signal.aws import _aws_client, _load_runner_session, _maybe_load_from_ssm  # noqa: E402,F401
from morning_signal.claude import EDITION_LABELS, generate_script, is_non_trading_day, opening_line  # noqa: E402,F401
from morning_signal.config import load_config, load_prompt  # noqa: E402,F401
from morning_signal.notify import make_doctor, notify_success  # noqa: E402,F401
from morning_signal.publish import publish_to_s3  # noqa: E402,F401
from morning_signal.tts import _adjust_speed, _chunk_text, _concat_mp3s, synthesize, tts_google, tts_polly  # noqa: E402,F401

__all__ = [
    "EDITION_LABELS",
    "GENERATE_SLOT_HOUR",
    "_adjust_speed",
    "_aws_client",
    "_chunk_text",
    "_concat_mp3s",
    "_default_date",
    "_default_edition",
    "_episode_stem",
    "_existing_episode",
    "_load_runner_session",
    "_make_progress",
    "_maybe_load_from_ssm",
    "generate_script",
    "hours_since_generate_slot",
    "is_non_trading_day",
    "load_config",
    "load_prompt",
    "main",
    "make_doctor",
    "notify_success",
    "opening_line",
    "publish_to_s3",
    "save_metadata",
    "save_script",
    "synthesize",
    "tts_google",
    "tts_polly",
]

# Mutable module-level paths + AWS session live in their canonical homes
# (config.py for paths, aws.py for session). Tests historically read these
# off the same module they reload, so a __getattr__ shim forwards lookups
# to the canonical homes — preserves `episode.CONFIG_FILE` semantics while
# allowing `_maybe_load_from_ssm` to mutate `_config.CONFIG_FILE` and have
# the change visible through both surfaces.
_FORWARDED_ATTRS = {
    "CONFIG_FILE": ("config", "CONFIG_FILE"),
    "PROMPT_FILE": ("config", "PROMPT_FILE"),
    "PROMPT_WEEKEND_FILE": ("config", "PROMPT_WEEKEND_FILE"),
    "EPISODES_DIR": ("config", "EPISODES_DIR"),
    "SCRIPTS_DIR": ("config", "SCRIPTS_DIR"),
    "FEED_FILE": ("config", "FEED_FILE"),
    "_AWS_SESSION": ("aws", "_AWS_SESSION"),
}


def __getattr__(name: str):
    if name in _FORWARDED_ATTRS:
        mod_name, attr = _FORWARDED_ATTRS[name]
        target = _config if mod_name == "config" else _aws
        return getattr(target, attr)
    raise AttributeError(f"module 'morning_signal.episode' has no attribute {name!r}")


def _dry_run_report(config: dict, args) -> None:
    """Print a setup-validation summary without making any API calls."""
    import os
    log.info(f"DRY RUN — would generate {args.edition.upper()} edition for {args.date}")
    log.info(f"  Claude model:      {config.get('claude_model')}")
    log.info(f"  Anthropic key:     {'set (' + str(len(os.environ.get('ANTHROPIC_API_KEY', ''))) + ' chars)' if os.environ.get('ANTHROPIC_API_KEY') else 'MISSING — wizard or env var needed'}")
    log.info(f"  S3 bucket:         {config.get('s3_bucket')}")
    log.info(f"  Feed base URL:     {config.get('base_url')}")
    _tts = config.get('tts', {})
    _tts_engine = _tts.get('engine', 'polly')
    _tts_voice = _tts.get('google_voice') if _tts_engine == 'google' else f"{_tts.get('polly_voice')}/{_tts.get('polly_engine')}"
    log.info(f"  TTS:               {_tts_engine} · {_tts_voice} · {_tts.get('speed')}x")
    import imageio_ffmpeg
    log.info(f"  ffmpeg:            {imageio_ffmpeg.get_ffmpeg_version()} at {imageio_ffmpeg.get_ffmpeg_exe()}")  # raises when none runs
    log.info(f"  Notifications:     {'enabled → ' + str(config.get('notifications', {}).get('recipients', [])) if config.get('notifications', {}).get('enabled') else 'disabled'}")
    # AWS reach check (no boto3 call — just the credential resolution)
    try:
        import boto3
        creds = boto3.Session().get_credentials()
        log.info(f"  AWS creds:         {'found' if creds else 'NOT FOUND'}")
    except Exception as e:
        log.info(f"  AWS creds:         error checking: {e}")
    log.info(f"  Output dir:        {_config.EPISODES_DIR}")
    if os.environ.get(_config.CONFIG_ENV_VAR):
        log.info(f"  Prompts:           {_config.CONFIG_FILE} (weekday {len(load_prompt())} chars, "
                 f"weekend {len(load_prompt(weekend=True))} chars)")
    else:
        log.info(f"  Prompt:            {_config.PROMPT_FILE} ({_config.PROMPT_FILE.stat().st_size if _config.PROMPT_FILE.exists() else 0} bytes)")
        log.info(f"  Weekend prompt:    {_config.PROMPT_WEEKEND_FILE} ({_config.PROMPT_WEEKEND_FILE.stat().st_size if _config.PROMPT_WEEKEND_FILE.exists() else 0} bytes)")
    nontd = is_non_trading_day(args.date)
    log.info(f"  Trading day check: {args.date} → {'NON-TRADING (weekend/holiday)' if nontd else 'trading day'}")
    if nontd and args.edition == "pm":
        log.info("  ↳ PM edition would be skipped (weekend AM ships the deeper edition).")
    log.info("Dry run complete — no API calls made, no files written.")


def main():
    parser = argparse.ArgumentParser(description="Morning Signal podcast generator")
    parser.add_argument("--date", default=None,
                        help="Episode date (YYYY-MM-DD). Default: today on the Pacific clock.")
    parser.add_argument("--edition", choices=["am", "pm"], default=None,
                        help="Edition (am|pm). Default: inferred from clock (am if before noon PT).")
    parser.add_argument("--script-only", action="store_true",
                        help="Script only — no TTS, no publish")
    parser.add_argument("--no-publish", action="store_true",
                        help="Generate locally, skip S3")
    parser.add_argument("--publish-only", action="store_true",
                        help="Rebuild feed and re-publish existing episodes. Fails if the feed then lacks this edition")
    parser.add_argument("--force", action="store_true",
                        help="Force regenerate + re-upload even if episode already exists. With --publish-only: "
                             "publish even if something in the live feed is lost by it")
    parser.add_argument("--dry-run", action="store_true",
                        help="Validate setup (config, prompt, env, AWS creds) without making any API calls")
    args = parser.parse_args()

    if args.date is None:
        args.date = _default_date()
    if args.edition is None:
        args.edition = _default_edition()

    _aws._AWS_SESSION = _aws._load_runner_session()
    _aws._maybe_load_from_ssm()

    config = _config.load_config()

    if args.dry_run:
        _dry_run_report(config, args)
        return

    if args.script_only or args.no_publish:
        _run(config, args)
    else:
        with alone(f"morning-signal {config['s3_bucket']}/{feed_key(config)}"):
            _run(config, args)


def _run(config: dict, args: argparse.Namespace) -> None:
    _config.EPISODES_DIR.mkdir(parents=True, exist_ok=True)
    _config.SCRIPTS_DIR.mkdir(parents=True, exist_ok=True)
    _finish_storing()  # what a run that was interrupted has left

    # Reconciliation check: `skip_dates:` and the console schedule manifest
    # (schedule.enabled) are two independent skip mechanisms, and the former
    # is checked first below — a stale skip_dates entry left over after
    # switching to the console calendar silently no-ops the run before the
    # manifest is ever read. Root-caused 2026-07-10: an operator had removed
    # the equivalent console schedule-manifest entry but the SSM skip_dates
    # list still held the old date, eating that day's episode with zero
    # alert. Fire once per invocation; best-effort, never blocks the episode.
    if (config.get("schedule") or {}).get("enabled") and _config.parse_skip_dates(config):
        _msg = (
            "config `skip_dates` is non-empty while the console schedule "
            "manifest (schedule.enabled: true) is also active — if this "
            "list is stale, it will silently no-op today's run before the "
            "schedule manifest is ever checked."
        )
        log.warning(f"schedule: {_msg}")
        try:
            from morning_signal.watchdog import send_alert

            send_alert(config, args.edition, f"⚠️ morning-signal: {_msg}")
        except Exception:  # noqa: BLE001 — alerting must never block the episode
            log.warning(
                "schedule: stale skip_dates alert could not be sent",
                exc_info=True,
            )

    # Operator skip dates (config `skip_dates:`) suppress BOTH editions —
    # days the listener can't listen (travel, vacation). Clean no-op (exit 0,
    # no failure email); the watchdog honors the same list so the absent
    # episode doesn't page. `--force` is the explicit manual override for
    # "actually, produce it anyway"; --publish-only stays allowed (feed
    # rebuilds don't create an episode).
    if (
        not args.publish_only
        and not args.force
        and args.date in _config.parse_skip_dates(config)
    ):
        log.info(
            f"Skipping {args.edition} edition for {args.date}: date is in config "
            f"skip_dates (use --force to generate anyway)."
        )
        return

    # Console-scheduled entry for this date/edition (S3 schedule manifest,
    # config-gated default OFF — see schedule_override.py). Loaded ONCE
    # here and passed through to generate_script so the manifest is read a
    # single time per run. A ``skip`` entry is the console-schedulable
    # counterpart of the config skip_dates list above: same clean no-op,
    # same --force / --publish-only overrides, same watchdog suppression.
    # ``alert_on_failure=False``: an unreadable manifest fails soft toward
    # PRODUCING the regular episode (a pod you didn't want beats a missing
    # pod), and generate_script's own load path is the one that alerts.
    schedule_entry = None
    if not args.publish_only:
        schedule_entry = load_schedule_override(
            config, args.date, args.edition, alert_on_failure=False
        )
    if schedule_entry and schedule_entry["mode"] == "skip":
        if args.force:
            log.info(
                f"--force overrides the scheduled skip for {args.date}; "
                f"generating regular programming."
            )
            schedule_entry = None
        else:
            log.info(
                f"Skipping {args.edition} edition for {args.date}: scheduled "
                f"skip in the schedule manifest (use --force to generate "
                f"anyway)."
            )
            record_applied(config, args.date, args.edition, schedule_entry)
            return

    # Non-trading-day PM editions are skipped: weekends + NYSE holidays
    # ship a single deeper AM "weekend edition" instead. Cron fires both
    # AM + PM every day; the PM fire on a non-trading day no-ops here
    # without invoking Claude / Polly / S3 and without an error path
    # (cron exit 0, no failure email).
    if not args.publish_only and args.edition == "pm" and is_non_trading_day(args.date):
        log.info(f"Skipping PM edition for {args.date}: non-trading day (weekend AM ships the deeper edition).")
        return

    if not (args.script_only or args.no_publish):
        _archive.restore(config)
    # Front-door dedup: don't re-burn Claude+Polly+S3 on accidental re-runs.
    # Only a VERIFIED delivery counts as done. A generated-but-unpublished
    # episode (a publish or verify failure last time) resumes publication
    # from its existing audio with no LLM/TTS call (alpha-engine-config-I12901).
    state = "absent" if (args.publish_only or args.force) else _episode_state(args.date, args.edition)
    if state == "published":
        log.info(f"Episode {args.date}-{args.edition} already exists; skipping (use --force to regenerate).")
        if not (args.script_only or args.no_publish):
            verify_publication(config, args.date, args.edition)  # the feed may have lost it since
        return
    resume = state == "generated"
    if resume and (args.script_only or args.no_publish):
        log.info(
            f"Episode {args.date}-{args.edition} is already generated and "
            f"{'--script-only' if args.script_only else '--no-publish'} publishes "
            f"nothing; skipping (use --force to regenerate)."
        )
        return

    audio_path = None
    if resume:
        audio_path = _local_audio(_read_meta(args.date, args.edition))
        log.info(
            f"Episode {args.date}-{args.edition} was generated but its delivery "
            f"was never verified; resuming publication from {audio_path.name} "
            f"(no script or TTS regeneration)."
        )
    started = datetime.now()
    progress = _make_progress()

    # Build the flow-doctor that routes failure + healthy-completion
    # pings through Telegram. Returns (None, None) when notifications
    # are disabled or the Telegram creds aren't resolvable; in that
    # case ``doctor.guard()`` becomes a nullcontext and the success
    # ping no-ops, matching the pre-flow-doctor behaviour.
    doctor, success_notifier = make_doctor(config, args.edition)
    from contextlib import nullcontext
    guard = doctor.guard() if doctor is not None else nullcontext()

    try:
        with guard, progress:
            phase = progress.add_task("[bold blue]Initializing", total=None)
            if not args.publish_only and not resume:
                progress.update(phase, description="[bold blue]Generating script (Claude + web search)")
                script = generate_script(
                    config, args.date, args.edition,
                    schedule_entry=schedule_entry,
                )
                script_path = save_script(script, args.date, args.edition)
                title = _derive_title(schedule_entry)

                if not args.script_only:
                    _engine = config.get("tts", {}).get("engine", "polly")
                    progress.update(phase, description=f"[bold blue]Synthesizing audio ({_engine})")
                    _config.EPISODES_DIR.mkdir(parents=True, exist_ok=True)
                    with tempfile.TemporaryDirectory(dir=_config.EPISODES_DIR, prefix=".making-") as making:
                        audio = Path(making) / f"{_episode_stem(args.date, args.edition)}.mp3"
                        synthesize(script, audio, config)
                        audio_path = _store_episode(args.date, args.edition, audio, title)
                elif _episode_state(args.date, args.edition) == "absent":
                    _store_episode(args.date, args.edition, None, title)
                else:
                    log.info(f"The episode keeps its own script; the new one is {script_path}.")

            if not args.script_only and not args.no_publish:
                progress.update(phase, description="[bold blue]Publishing to S3")
                # All that wait, not only this run's: a remake whose publish failed
                # may be shorter than its live version, and must not stop later days.
                own = (args.date, args.edition)
                _archive.restore(config)  # another machine may have published while this one worked
                waiting = _waiting_episodes(config, *own)
                publish_to_s3(
                    config, fresh_uploads={f"{_episode_stem(*e)}.mp3" for e in waiting},
                    allow_loss=args.publish_only and args.force,
                )
                # The checkpoint follows VERIFIED delivery: the feed carries
                # this episode and its enclosure is present and non-empty.
                # Any failure above or here leaves the episode `generated`,
                # so the next ordinary run resumes publication. --publish-only
                # makes the same promise for an episode it did not make.
                progress.update(phase, description="[bold blue]Verifying feed delivery")
                for episode in waiting:
                    mark_published(config, *episode, verify_publication(config, *episode))
                if args.publish_only and own not in waiting and not _is_day_off(config, *own):
                    verify_publication(config, *own)
                _archive.keep_rest(config)

            progress.update(phase, description="[bold green]Done", completed=1)

        elapsed = (datetime.now() - started).total_seconds()
        log.info(f"Done in {elapsed:.0f}s.")
    except BaseException as exc:
        # doctor.guard() already filed the failure report via Telegram
        # before re-raising; we keep the local log line for journalctl
        # / systemd visibility and re-raise to preserve exit-code
        # semantics for the cron-runner.
        log.error(f"FAILED: {type(exc).__name__}: {exc}")
        raise

    # Success — notify only for full pipeline runs (not script-only / publish-only)
    if not args.script_only and not args.publish_only:
        notify_success(success_notifier, args, config, audio_path)


# Shared Console between Progress and the RichHandler logging in cli._setup_logging.
# Defining it here lets both modules import the same instance so they coordinate
# cursor/redraw operations instead of stepping on each other.
try:
    from rich.console import Console as _RichConsole
    _CONSOLE = _RichConsole()
except ImportError:
    _CONSOLE = None


def _make_progress():
    """Build a rich.progress context manager for TTY output, or a no-op for
    non-TTY (so systemd journal / cron logs stay clean plain text).
    """
    import sys
    if not sys.stdout.isatty() or _CONSOLE is None:
        return _NullProgress()
    try:
        from rich.progress import Progress, SpinnerColumn, TextColumn, TimeElapsedColumn
        return Progress(
            SpinnerColumn(),
            TextColumn("{task.description}"),
            TimeElapsedColumn(),
            console=_CONSOLE,
            transient=False,
        )
    except ImportError:
        return _NullProgress()


class _NullProgress:
    """No-op stand-in for rich.Progress when running in non-TTY contexts."""
    def __enter__(self): return self
    def __exit__(self, *_): return False
    def add_task(self, description: str, total=None): return 0
    def update(self, *args, **kwargs): pass
