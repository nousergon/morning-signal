"""Typer-based CLI for morning-signal.

Subcommands:
    generate    Generate + publish today's episode (or specific date / edition)
    preview     --script-only shorthand with an explicit prompt file (cheap testing)
    subscribe   Print the feed URL + Apple Podcasts deep link
    version     Print the package version
    init        Interactive setup wizard (stub in PR 2; full implementation in PR 3)

The legacy `python generate_episode.py [flags]` entry still works via the
backward-compat shim at the repo root, which calls `main()` here. That path
delegates to the `generate` subcommand by default so existing systemd/launchd
units don't need to change.
"""

from __future__ import annotations

import logging
import os
import sys
from pathlib import Path
from typing import Optional

import typer

from morning_signal import __version__

log = logging.getLogger("morning-signal")


def _env_file_paths() -> tuple[Path, ...]:
    """The files the CLI loads env vars from; the first hit for a key wins.

    The init wizard persists the Anthropic key in the second one. A service account can have no home
    folder, and then `Path.home()` raises.
    """
    try:
        return (Path.cwd() / ".env", Path.home() / ".config" / "morning-signal" / ".env")
    except RuntimeError:
        return (Path.cwd() / ".env",)


def _parse_env_file(path: Path) -> dict[str, str]:
    """Minimal KEY=value parser. Ignores comments + blank lines; strips
    surrounding quotes. Does NOT support multiline values or variable
    interpolation — keep your .env files simple.
    """
    pairs: dict[str, str] = {}
    for raw in path.read_text().splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        value = value.strip()
        if value and value[0] in ("'", '"') and value[-1] == value[0]:
            value = value[1:-1]
        if key:
            pairs[key] = value
    return pairs


def _load_env_files() -> None:
    """Populate os.environ from .env files for the local-CLI path.

    Skipped when MORNING_SIGNAL_USE_SSM=1 (production hosts get their secrets
    from SSM; .env files shouldn't override that). Existing env vars are never
    overwritten — explicit env > file fallback.
    """
    if os.environ.get("MORNING_SIGNAL_USE_SSM") == "1":
        return
    for env_path in _env_file_paths():
        if not env_path.exists():
            continue
        try:
            for key, value in _parse_env_file(env_path).items():
                os.environ.setdefault(key, value)
        except OSError:
            # Permissions or read errors shouldn't crash the CLI; just skip.
            continue

app = typer.Typer(
    name="morning-signal",
    help="Auto-generated daily briefing podcast: Claude + Polly + S3.",
    # Bare `morning-signal` shows help rather than generating — generation is a
    # billable side effect (Claude + TTS + S3), so it must be explicit. The
    # legacy `generate_episode.py` shim keeps its "bare == generate" contract
    # via _is_legacy_invocation()'s program-name gate.
    no_args_is_help=True,
    add_completion=False,
)


def _setup_logging() -> None:
    """Configure logging. In TTY contexts, route through rich.logging.RichHandler
    bound to the same Console as the Progress spinner — log lines render cleanly
    above the spinner instead of butting up against its elapsed-time counter.
    Non-TTY contexts (systemd journal, cron) keep the plain stdlib StreamHandler.
    """
    if sys.stdout.isatty():
        try:
            from rich.logging import RichHandler
            from morning_signal.episode import _CONSOLE
            handlers = [RichHandler(
                console=_CONSOLE,
                show_time=True,
                show_path=False,
                rich_tracebacks=True,
                markup=False,
            )]
            fmt = "%(message)s"
        except ImportError:
            handlers = None
            fmt = "%(asctime)s [%(levelname)s] %(message)s"
    else:
        handlers = None
        fmt = "%(asctime)s [%(levelname)s] %(message)s"

    logging.basicConfig(
        level=logging.INFO,
        format=fmt,
        datefmt="[%H:%M:%S]",
        handlers=handlers,
        force=True,
    )
    # Quiet anthropic's httpx INFO line so the progress region isn't noisy.
    logging.getLogger("httpx").setLevel(logging.WARNING)
    logging.getLogger("anthropic").setLevel(logging.WARNING)


@app.command()
def generate(
    date: str = typer.Option(
        None,
        "--date",
        help="Episode date (YYYY-MM-DD). Defaults to today.",
    ),
    edition: Optional[str] = typer.Option(
        None,
        "--edition",
        help="Edition (am|pm). Default: inferred from Pacific clock.",
    ),
    script_only: bool = typer.Option(
        False, "--script-only", help="Generate the script only — skip TTS + S3 publish."
    ),
    no_publish: bool = typer.Option(
        False, "--no-publish", help="Generate locally, skip S3."
    ),
    publish_only: bool = typer.Option(
        False, "--publish-only", help="Rebuild feed + re-publish existing episodes. Fails if the feed then lacks this edition."
    ),
    force: bool = typer.Option(
        False, "--force", help="Regenerate + re-upload even if the episode already exists. With --publish-only: "
        "publish even if something in the live feed is lost by it."
    ),
    dry_run: bool = typer.Option(
        False, "--dry-run",
        help="Validate setup (config + prompt + env + AWS creds) without any API calls.",
    ),
) -> None:
    """Generate + publish today's episode."""
    _setup_logging()

    # Translate typer kwargs to argv form expected by episode.main().
    argv = ["morning-signal"]
    if date:
        argv += ["--date", date]
    if edition:
        if edition not in ("am", "pm"):
            typer.echo(f"Invalid --edition {edition!r}; must be 'am' or 'pm'.", err=True)
            raise typer.Exit(code=2)
        argv += ["--edition", edition]
    if script_only:
        argv.append("--script-only")
    if no_publish:
        argv.append("--no-publish")
    if publish_only:
        argv.append("--publish-only")
    if force:
        argv.append("--force")
    if dry_run:
        argv.append("--dry-run")

    from morning_signal.episode import main as episode_main
    sys.argv = argv
    episode_main()


@app.command()
def preview(
    prompt_file: Path = typer.Argument(
        ...,
        exists=True,
        file_okay=True,
        dir_okay=False,
        readable=True,
        help="Path to a prompt.md to test (overrides the live one in config).",
    ),
    date: str = typer.Option(
        None, "--date", help="Episode date for the preview script. Defaults to today."
    ),
    edition: Optional[str] = typer.Option(
        None, "--edition", help="Edition (am|pm). Default: inferred from Pacific clock."
    ),
) -> None:
    """Cheap script-only run using an alternate prompt file.

    Useful for iterating on prompt.md changes without burning Polly + S3.
    """
    _setup_logging()

    from morning_signal import config as _config
    _config.PREVIEW_PROMPT_FILE = prompt_file

    argv = ["morning-signal", "--script-only"]
    if date:
        argv += ["--date", date]
    if edition:
        argv += ["--edition", edition]

    from morning_signal.episode import main as episode_main
    sys.argv = argv
    episode_main()


@app.command()
def subscribe() -> None:
    """Print the feed URL + Apple Podcasts deep link."""
    _setup_logging()

    from morning_signal import aws as _aws
    from morning_signal.config import load_config

    # Pull the runner-role session + SSM config in case we're invoked on the EC2.
    _aws._AWS_SESSION = _aws._load_runner_session()
    _aws._maybe_load_from_ssm()

    config = load_config()
    base_url = config["base_url"].rstrip("/")
    prefix = config.get("s3_prefix", "").strip("/")
    if prefix:
        prefix = f"{prefix}/"
    feed_url = f"{base_url}/{prefix}feed.xml"

    typer.echo("Feed URL:")
    typer.echo(f"  {feed_url}")
    typer.echo("")
    typer.echo("Subscribe in Apple Podcasts (iOS):")
    typer.echo("  Library → ··· top-right → 'Follow a Show by URL…' → paste:")
    typer.echo(f"  {feed_url}")
    typer.echo("")
    typer.echo("Or open directly (iOS / macOS):")
    typer.echo(f"  podcast://{feed_url.split('://', 1)[1]}")
    typer.echo("")
    typer.echo("Overcast / Pocket Casts: 'Add URL' with the feed URL above.")


@app.command()
def watchdog(
    date: str = typer.Option(
        None, "--date", help="Episode date (YYYY-MM-DD). Defaults to today (Pacific)."
    ),
    edition: Optional[str] = typer.Option(
        None, "--edition", help="Edition (am|pm). Default: inferred from Pacific clock."
    ),
    max_age_hours: float = typer.Option(
        6.0, "--max-age-hours", help="Alert if the episode's S3 object is older than this."
    ),
    generate_window_hours: float = typer.Option(
        2.0, "--generate-window-hours",
        help=(
            "Only run the freshness check within this many hours of the edition's "
            "expected generate slot. Invocations outside the window (e.g. a systemd "
            "timer re-armed by an unrelated infra reinstall hours later) skip cleanly "
            "instead of false-alarming on staleness."
        ),
    ),
    notify: bool = typer.Option(
        False, "--notify",
        help="Send a Telegram alert via the configured notifier when the check fails.",
    ),
) -> None:
    """Verify today's episode actually landed in S3 (outcome-based health check).

    Exits 0 when the episode is present + fresh, 1 otherwise. Run it on a timer
    shortly after the generate slot to catch the SILENT failure modes the
    in-process notifier cannot report: bootstrap/AssumeRole/SSM failures, the
    timer never firing, or an OOM kill. A bootstrap failure here surfaces as a
    non-zero exit (the deployment wrapper turns that into an alert from an
    identity independent of the runner role).

    Invocations outside the ``--generate-window-hours`` tolerance of the
    edition's expected generate slot exit 0 with a skip line instead of
    running the freshness check — a systemd ``Persistent=true`` timer can
    re-fire the oneshot service hours off-schedule (e.g. re-armed by an
    unrelated infra reinstall), and ``max_age_hours`` staleness isn't a
    meaningful signal at that point either way.
    """
    _setup_logging()

    from morning_signal import aws as _aws
    from morning_signal.config import load_config
    from morning_signal.episode import _default_date, _default_edition, hours_since_generate_slot
    from morning_signal.watchdog import (
        EpisodeMissing,
        EpisodeStale,
        FeedUndelivered,
        check_episode_fresh,
        check_feed_delivers,
        send_alert,
    )

    _aws._AWS_SESSION = _aws._load_runner_session()
    _aws._maybe_load_from_ssm()
    config = load_config()

    date = date or _default_date()
    edition = edition or _default_edition()

    # Guard against invocations far outside the "shortly after generate"
    # window this check is designed for — e.g. deploy-on-merge reinstalling
    # the watchdog timer (systemd re-arms + immediately fires the oneshot)
    # hours after the real generate slot. Outside the window, staleness is
    # not a meaningful signal either way, so skip rather than false-alarm.
    elapsed = hours_since_generate_slot(edition)
    if elapsed < 0 or elapsed > generate_window_hours:
        log.info(
            f"Watchdog SKIP: invoked outside expected check window "
            f"({elapsed:+.1f}h from the {edition} generate slot; window is "
            f"0-{generate_window_hours:.1f}h after)."
        )
        return

    # A configured skip date means the episode is EXPECTED to be absent —
    # exit 0 with an explicit line, or the watchdog would page on every
    # planned skip (same list the generate guard reads).
    from morning_signal.config import parse_skip_dates

    if date in parse_skip_dates(config):
        log.info(
            f"Watchdog OK: {date} is in config skip_dates — episode absence is expected."
        )
        return

    # A console-scheduled skip (schedule manifest, mode=skip) is the same
    # expected absence. ``alert_on_failure=False``: the watchdog IS the
    # alerting layer — an unreadable manifest must fail toward CHECKING
    # freshness (and paging on a genuinely missing episode), never toward
    # silently suppressing the page.
    from morning_signal.schedule_override import load_schedule_override

    sched_entry = load_schedule_override(
        config, date, edition, alert_on_failure=False
    )
    if sched_entry and sched_entry["mode"] == "skip":
        log.info(
            f"Watchdog OK: {date} is a scheduled skip in the schedule "
            f"manifest — episode absence is expected."
        )
        return

    try:
        # First the feed: it is what subscribers read (alpha-engine-config-I12901), and it names the MP3.
        url = check_feed_delivers(config, date, edition)
        last_modified = check_episode_fresh(
            config, date, edition, max_age_hours=max_age_hours, url=url
        )
    except (EpisodeMissing, EpisodeStale, FeedUndelivered) as exc:
        message = (
            f"🚨 Morning Signal watchdog: {edition.upper()} episode for {date} "
            f"is MISSING/STALE — {exc}"
        )
        log.error(message)
        if notify:
            send_alert(config, edition, message)
        raise typer.Exit(code=1)

    log.info(
        f"Watchdog OK: {edition} episode for {date} present and in the feed "
        f"(LastModified={last_modified.isoformat()})."
    )


@app.command()
def version() -> None:
    """Print the package version."""
    typer.echo(f"morning-signal {__version__}")


@app.command()
def init() -> None:
    """Interactive setup wizard.

    Walks through AWS credential check, Anthropic key validation, S3 bucket
    bootstrap (create + public-read policy + CORS), config.yaml + prompt.md
    write, scheduler installation (launchd / systemd-user / cron based on OS),
    and an optional smoke test.
    """
    _setup_logging()
    from morning_signal.init.wizard import run
    code = run()
    if code != 0:
        raise typer.Exit(code=code)


def main() -> None:
    """Entry point for the `morning-signal` console script.

    Also called by the legacy `python generate_episode.py` shim at repo root.
    When invoked with the legacy single-command argv (no subcommand, just flags
    like --date / --script-only / etc.), transparently dispatch to `generate`
    so existing systemd/launchd units stay working.
    """
    _load_env_files()
    if _is_legacy_invocation(sys.argv):
        # Insert 'generate' as the subcommand so typer routes correctly.
        sys.argv = [sys.argv[0], "generate", *sys.argv[1:]]
    app()


def _is_legacy_invocation(argv: list[str]) -> bool:
    """True if argv should transparently route to the `generate` subcommand.

    Two legacy shapes route to `generate`:

    1. **Flag-only argv** — ``prog [--flag ...]`` with no subcommand (the
       pre-typer invocation pattern).
    2. **Bare argv from the `generate_episode.py` shim** — a no-arg
       ``python generate_episode.py`` whose documented contract is "generate
       today's episode" (the prod systemd unit historically pointed here). We
       gate this on the program name: the ``morning-signal`` console script is
       deliberately NOT treated as legacy on a bare invocation, so a stray
       ``morning-signal`` shows help (``no_args_is_help``) rather than silently
       burning a Claude + TTS + S3 episode.
    """
    if len(argv) < 2:
        prog = os.path.basename(argv[0]) if argv else ""
        return prog == "generate_episode.py"
    # If argv[1] is a known typer subcommand, it's NOT legacy.
    if argv[1] in {
        "generate", "preview", "subscribe", "version", "init", "watchdog",
        "--help", "-h",
    }:
        return False
    return argv[1].startswith("-")


if __name__ == "__main__":
    main()
