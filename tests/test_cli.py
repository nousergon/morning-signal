"""Tests for the typer CLI."""

from __future__ import annotations


import pytest
from typer.testing import CliRunner

from morning_signal import config as _config
from morning_signal.cli import app


@pytest.fixture
def runner() -> CliRunner:
    return CliRunner()


# ── version ──────────────────────────────────────────────────────────────────


def test_version_prints_package_version(runner):
    from morning_signal import __version__

    result = runner.invoke(app, ["version"])
    assert result.exit_code == 0
    assert __version__ in result.stdout


# ── subscribe ────────────────────────────────────────────────────────────────


def test_subscribe_prints_feed_url(runner, tmp_path, monkeypatch):
    cfg = tmp_path / "config.yaml"
    cfg.write_text(
        "base_url: https://example.com\n"
        "s3_bucket: x\n"
        "s3_prefix: ''\n"
        "podcast:\n"
        "  title: t\n"
        "  description: d\n"
    )
    monkeypatch.setattr(_config, "CONFIG_FILE", cfg)
    result = runner.invoke(app, ["subscribe"])
    assert result.exit_code == 0
    assert "https://example.com/feed.xml" in result.stdout
    assert "Apple Podcasts" in result.stdout


def test_subscribe_respects_s3_prefix(runner, tmp_path, monkeypatch):
    cfg = tmp_path / "config.yaml"
    cfg.write_text(
        "base_url: https://example.com\n"
        "s3_bucket: x\n"
        "s3_prefix: 'shows/morning'\n"
        "podcast:\n"
        "  title: t\n"
        "  description: d\n"
    )
    monkeypatch.setattr(_config, "CONFIG_FILE", cfg)
    result = runner.invoke(app, ["subscribe"])
    assert result.exit_code == 0
    assert "https://example.com/shows/morning/feed.xml" in result.stdout


# ── generate (routing) ───────────────────────────────────────────────────────


FLAGS = ("script_only", "no_publish", "publish_only", "force", "dry_run")


@pytest.fixture
def episode_calls(monkeypatch):
    """What each call of episode.main got: date, edition and the flags that were set."""
    calls = []
    monkeypatch.setattr(
        "morning_signal.episode.main",
        lambda date, edition, **flags: calls.append((date, edition, {f for f, on in flags.items() if on})),
    )
    return calls


def test_generate_passes_date_and_edition(runner, episode_calls):
    result = runner.invoke(app, ["generate", "--date", "2026-05-14", "--edition", "pm"])
    assert result.exit_code == 0, result.stdout
    assert episode_calls == [("2026-05-14", "pm", set())]


@pytest.mark.parametrize("flag", FLAGS)
def test_generate_passes_each_flag_as_itself(runner, episode_calls, flag):
    assert runner.invoke(app, ["generate", f"--{flag.replace('_', '-')}"]).exit_code == 0
    assert episode_calls == [(None, None, {flag})]


def test_generate_rejects_bad_edition(runner):
    result = runner.invoke(app, ["generate", "--edition", "xx"])
    assert result.exit_code == 2


# ── preview ──────────────────────────────────────────────────────────────────


def test_preview_overrides_prompt_file_and_runs_script_only(runner, tmp_path, monkeypatch):
    custom_prompt = tmp_path / "custom-prompt.md"
    custom_prompt.write_text("# Custom prompt for preview")

    # The release's own prompts must not win over the file under test, on a weekend either.
    settings = tmp_path / "settings.yaml"
    settings.write_text("prompts: {weekday: live, weekend: live}\n")
    monkeypatch.setenv("MORNING_SIGNAL_CONFIG", str(settings))
    monkeypatch.setattr(_config, "CONFIG_FILE", settings)
    monkeypatch.setattr(_config, "PREVIEW_PROMPT_FILE", None)
    seen_prompt = []
    seen_flags = []

    def fake_main(date, edition, **flags):
        seen_prompt.extend([_config.load_prompt(), _config.load_prompt(weekend=True)])
        seen_flags.append(flags)

    monkeypatch.setattr("morning_signal.episode.main", fake_main)
    result = runner.invoke(app, ["preview", str(custom_prompt)])
    assert result.exit_code == 0, result.stdout
    assert seen_prompt == ["# Custom prompt for preview"] * 2
    assert seen_flags == [{"script_only": True}]


def test_preview_errors_on_missing_prompt_file(runner, tmp_path):
    result = runner.invoke(app, ["preview", str(tmp_path / "nope.md")])
    assert result.exit_code != 0
