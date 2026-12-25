"""Typer-based CLI for morning-signal.

Subcommands:
    generate    Generate + publish today's episode (or specific date / edition)
    preview     --script-only shorthand with an explicit prompt file (cheap testing)
    subscribe   Print the feed URL + Apple Podcasts deep link
    version     Print the package version
    init        Interactive setup wizard (stub in PR 2; full implementation in PR 3)
"""

from __future__ import annotations

import logging
import os
import sys
from enum import Enum
from pathlib import Path
from typing import Optional

import typer

from morning_signal import __version__

log = logging.getLogger("morning-signal")


# Paths the CLI auto-loads env vars from, in order. Earlier entries take
# precedence (the first hit for a given key wins). `~/.config/morning-signal/.env`
# is where the init wizard persists the Anthropic key.
_ENV_FILE_PATHS = (
    Path.cwd() / ".env",
    Path.home() / ".config" / "morning-signal" / ".env",
)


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
    for env_path in _ENV_FILE_PATHS:
        if not env_path.exists():
            continue
        try:
            for key, value in _parse_env_file(env_path).items():
                os.environ.setdefault(key, value)
        except OSError:
            # Permissions or read errors shouldn't crash the CLI; just skip.
            continue


class Edition(str, Enum):
    am = "am"
    pm = "pm"


EDITION_OPTION = typer.Option(None, "--edition", help="Which edition. Default: by the Pacific clock.")

app = typer.Typer(
    name="morning-signal",
    help="Auto-generated daily briefing podcast: Claude + Polly + S3.",
    # Bare `morning-signal` shows help rather than generating — generation is a
    # billable side effect (Claude + TTS + S3), so it must be explicit.
    no_args_is_help=True,
    add_completion=False,
)


def _setup_logging() -> None:
    """Plain lines for a journal; in a terminal, lines that share the spinner's console."""
    handlers: list[logging.Handler] = [logging.StreamHandler()]
    fmt = "%(asctime)s [%(levelname)s] %(message)s"
    if sys.stdout.isatty():
        from rich.logging import RichHandler

        from morning_signal.episode import CONSOLE
        handlers = [RichHandler(console=CONSOLE, show_path=False, rich_tracebacks=True)]
        fmt = "%(message)s"
    logging.basicConfig(level=logging.INFO, format=fmt, datefmt="[%H:%M:%S]", handlers=handlers, force=True)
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
    edition: Optional[Edition] = EDITION_OPTION,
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

    from morning_signal import episode
    episode.main(
        date,
        edition.value if edition else None,
        script_only=script_only,
        no_publish=no_publish,
        publish_only=publish_only,
        force=force,
        dry_run=dry_run,
    )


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
    edition: Optional[Edition] = EDITION_OPTION,
) -> None:
    """Cheap script-only run using an alternate prompt file.

    Useful for iterating on prompt.md changes without burning Polly + S3.
    """
    _setup_logging()

    from morning_signal import config as _config
    _config.PREVIEW_PROMPT_FILE = prompt_file

    from morning_signal import episode
    episode.main(date, edition.value if edition else None, script_only=True)


@app.command()
def subscribe() -> None:
    """Print the feed URL + Apple Podcasts deep link."""
    _setup_logging()

    from morning_signal import aws

    config = aws.load_config()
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
    edition: Optional[Edition] = EDITION_OPTION,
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
) -> None:
    """Check that today's episode is in the bucket and in the feed; exit 1 when it is not.

    Run it on a timer shortly after the episode is due. It catches what the exit status of
    ``generate`` cannot show, above all a run that never started.
    """
    _setup_logging()
    from morning_signal import aws, episode
    from morning_signal.schedule_override import load_schedule_override
    from morning_signal.watchdog import EpisodeMissing, EpisodeStale, FeedUndelivered, check_episode_fresh, check_feed_delivers

    config = aws.load_config()
    date = date or episode._default_date()
    edition = edition.value if edition else episode._default_edition()

    # A timer that is reinstalled fires at once, at any hour, when an old episode means nothing.
    elapsed = episode.hours_since_generate_slot(edition)
    if not 0 <= elapsed <= generate_window_hours:
        log.info(
            f"Watchdog SKIP: {elapsed:+.1f}h from the {edition} generate slot, outside the check "
            f"window of 0-{generate_window_hours:.1f}h."
        )
        return
    reason = episode.day_off(config, date, edition, load_schedule_override(config, date, edition))
    if reason:
        log.info(f"Watchdog OK: no {edition} episode is expected for {date}: {reason}.")
        return
    try:
        last_modified = check_episode_fresh(config, date, edition, max_age_hours=max_age_hours)
        check_feed_delivers(config, date, edition)
    except (EpisodeMissing, EpisodeStale, FeedUndelivered) as exc:
        log.error(f"Watchdog: {edition.upper()} episode for {date} is MISSING/STALE — {exc}")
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
    """Entry point for the `morning-signal` console script."""
    _load_env_files()
    app()


if __name__ == "__main__":
    main()
