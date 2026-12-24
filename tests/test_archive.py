"""Failure prevented: the machine's disk is lost, and with it every script and all episode details."""

from __future__ import annotations

import shutil

import pytest
from moto import mock_aws

from morning_signal import config as _config
from tests.test_publish_checkpoint import BUCKET, DATE, STEM, _bucket, _run, env  # noqa: F401


def _files():
    return {p.name: p.read_bytes() for f in (_config.EPISODES_DIR, _config.SCRIPTS_DIR) for p in f.iterdir()}


@mock_aws
def test_a_new_machine_gets_every_file_back_and_publishes_the_same_feed(env, monkeypatch):  # noqa: F811
    ge, config, calls = env
    s3 = _bucket()
    _run(ge, monkeypatch)
    before = _files()
    for folder in (_config.EPISODES_DIR, _config.SCRIPTS_DIR):
        shutil.rmtree(folder)

    _run(ge, monkeypatch)  # the same day again: nothing is made or paid for twice
    assert calls == ["llm", "tts"]
    assert _files() == before
    _run(ge, monkeypatch, "--publish-only")
    assert STEM in s3.get_object(Bucket=BUCKET, Key="feed.xml")["Body"].read().decode()


@mock_aws
def test_a_changed_script_replaces_its_archived_one_and_a_local_file_is_never_overwritten(env, monkeypatch):  # noqa: F811
    ge, config, _ = env
    s3 = _bucket()
    _run(ge, monkeypatch)
    script = _config.SCRIPTS_DIR / f"{STEM}.md"
    script.write_text("A longer, corrected briefing for today.")
    _run(ge, monkeypatch, "--publish-only")
    assert script.read_text().startswith("A longer")
    assert s3.get_object(Bucket=BUCKET, Key=f"archive/scripts/{STEM}.md")["Body"].read() == script.read_bytes()


@mock_aws
def test_an_archive_that_cannot_be_read_stops_the_run_before_it_pays(env, monkeypatch):  # noqa: F811
    ge, _, calls = env  # no bucket at all
    with pytest.raises(Exception, match="NoSuchBucket"):
        _run(ge, monkeypatch, date=DATE)
    assert calls == []
