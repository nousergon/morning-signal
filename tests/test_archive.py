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


@mock_aws
def test_a_failed_upload_is_made_up_by_the_next_run_although_the_episode_is_out(env, monkeypatch):  # noqa: F811
    ge, _, calls = env
    _bucket()
    with monkeypatch.context() as broken:
        broken.setattr(ge._archive, "keep", lambda config: (_ for _ in ()).throw(OSError("no network")))
        with pytest.raises(OSError):
            _run(ge, monkeypatch)
    _run(ge, monkeypatch)
    before = _files()
    for folder in (_config.EPISODES_DIR, _config.SCRIPTS_DIR):
        shutil.rmtree(folder)
    _run(ge, monkeypatch)
    assert _files() == before and calls == ["llm", "tts"]


@mock_aws
def test_an_older_machine_takes_the_newer_take_and_never_overwrites_it(env, monkeypatch, tmp_path):  # noqa: F811
    ge, _, _ = env
    s3 = _bucket()
    _run(ge, monkeypatch)
    folders = (_config.EPISODES_DIR, _config.SCRIPTS_DIR)
    for folder in folders:
        shutil.copytree(folder, tmp_path / "older" / folder.name)
    script = _config.SCRIPTS_DIR / f"{STEM}.md"
    monkeypatch.setattr(ge, "generate_script", lambda *a, **k: "A new take.")
    monkeypatch.setattr(ge, "synthesize", lambda text, path, config: path.write_bytes(b"new audio"))
    _run(ge, monkeypatch, "--force")
    newer = _files()

    for folder in folders:
        shutil.rmtree(folder)
        shutil.copytree(tmp_path / "older" / folder.name, folder)
    assert script.read_text() != "A new take."
    _run(ge, monkeypatch, "--publish-only")
    assert _files() == newer
    assert s3.get_object(Bucket=BUCKET, Key=f"archive/scripts/{STEM}.md")["Body"].read() == b"A new take."

    # Both changed: nothing is uploaded, and the message names the file.
    s3.put_object(Bucket=BUCKET, Key=f"archive/scripts/{STEM}.md", Body=b"Corrected elsewhere.")
    script.write_text("Corrected here.")
    with pytest.raises(RuntimeError, match=f"{STEM}.md was changed here"):
        _run(ge, monkeypatch, "--publish-only")
    assert script.read_text() == "Corrected here."
    assert s3.get_object(Bucket=BUCKET, Key=f"archive/scripts/{STEM}.md")["Body"].read() == b"Corrected elsewhere."
