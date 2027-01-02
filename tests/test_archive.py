"""Failure prevented: the machine's disk is lost, and with it every script and all episode details."""

from __future__ import annotations

import json
import shutil
import socket
from pathlib import Path

import pytest
from moto import mock_aws

from morning_signal import archive
from morning_signal import config as _config
from morning_signal.publish import FeedLoss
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


def _set_aside(to):
    for folder in (_config.EPISODES_DIR, _config.SCRIPTS_DIR):
        shutil.copytree(folder, to / folder.name)


def _switch_to(machine):
    for folder in (_config.EPISODES_DIR, _config.SCRIPTS_DIR):
        shutil.rmtree(folder)
        shutil.copytree(machine / folder.name, folder)


def _next_take(ge, monkeypatch, text, audio):
    monkeypatch.setattr(ge, "generate_script", lambda *a, **k: text)
    monkeypatch.setattr(ge, "synthesize", lambda script, path, config: path.write_bytes(audio))


@mock_aws
def test_a_failed_upload_leaves_the_episode_waiting_and_the_next_run_repeats_it(env, monkeypatch):  # noqa: F811
    ge, _, calls = env
    s3 = _bucket()
    with monkeypatch.context() as broken:
        broken.setattr(ge._archive, "keep", lambda *a: (_ for _ in ()).throw(OSError("no network")))
        with pytest.raises(OSError):
            _run(ge, monkeypatch)
    _run(ge, monkeypatch)
    assert calls == ["llm", "tts"]
    kept = json.loads(s3.get_object(Bucket=BUCKET, Key=f"archive/{STEM}.json")["Body"].read())
    assert kept["script"] == "Today's briefing." and kept["published_at"]


@mock_aws
def test_an_older_machine_takes_the_newer_take_and_a_damaged_file_is_replaced(env, monkeypatch, tmp_path):  # noqa: F811
    ge, _, _ = env
    s3 = _bucket()
    _run(ge, monkeypatch)
    _set_aside(tmp_path / "older")
    _next_take(ge, monkeypatch, "A new take.", b"new audio")
    _run(ge, monkeypatch, "--force")
    newer, archived = _files(), s3.get_object(Bucket=BUCKET, Key=f"archive/{STEM}.json")["Body"].read()

    _switch_to(tmp_path / "older")
    _run(ge, monkeypatch, "--publish-only")
    assert _files() == newer
    for name in (f"{STEM}.md", f"{STEM}.json"):
        next(p for f in (_config.EPISODES_DIR, _config.SCRIPTS_DIR) for p in f.glob(name)).write_text("")
        _run(ge, monkeypatch)
        assert _files() == newer
    (_config.EPISODES_DIR / f"{STEM}.mp3").write_bytes(b"new")  # cut off
    _run(ge, monkeypatch, "--publish-only")
    assert _files() == newer
    assert s3.get_object(Bucket=BUCKET, Key=f"archive/{STEM}.json")["Body"].read() == archived


@mock_aws
def test_show_notes_taken_back_in_the_archive_leave_the_feed_once_confirmed(env, monkeypatch):  # noqa: F811
    ge, _, _ = env
    s3 = _bucket()
    monkeypatch.setattr(ge, "generate_script", lambda *a, **k: "briefing. " * 300)  # long enough for a duration
    _run(ge, monkeypatch)
    key = f"archive/{STEM}.json"
    kept = json.loads(s3.get_object(Bucket=BUCKET, Key=key)["Body"].read())
    s3.put_object(Bucket=BUCKET, Key=key, Body=json.dumps(kept | {"script": ""}).encode())
    with pytest.raises(FeedLoss):  # a feed that got shorter waits for a person, as the README says
        _run(ge, monkeypatch, "--publish-only")
    _run(ge, monkeypatch, "--publish-only", "--force")
    assert "briefing." not in s3.get_object(Bucket=BUCKET, Key="feed.xml")["Body"].read().decode()
    assert json.loads(s3.get_object(Bucket=BUCKET, Key=key)["Body"].read())["script"] == ""


@mock_aws
@pytest.mark.parametrize("other_is_later", [True, False])
def test_of_two_machines_that_make_one_day_the_later_take_wins_on_both(env, monkeypatch, tmp_path, other_is_later):  # noqa: F811
    """Also while this one was still at work: feed, audio and archive are never of two takes."""
    ge, config, _ = env
    s3 = _bucket()
    _next_take(ge, monkeypatch, "Take of the other machine.", b"other audio")
    _run(ge, monkeypatch, "--no-publish")
    _set_aside(tmp_path / "other")
    for folder in (_config.EPISODES_DIR, _config.SCRIPTS_DIR):
        shutil.rmtree(folder)
        folder.mkdir()
    if other_is_later:
        path = tmp_path / "other" / _config.EPISODES_DIR.name / f"{STEM}.json"
        path.write_text(json.dumps(json.loads(path.read_text()) | {"generated_at": "2099-01-01T00:00:00+00:00"}))

    def slow_voice(script, path, config):
        path.write_bytes(b"own audio, longer")
        _set_aside(tmp_path / "own")
        _switch_to(tmp_path / "other")
        ge.publish_to_s3(config, fresh_uploads={f"{STEM}.mp3"})
        ge.mark_published(config, DATE, "am", "url")
        _switch_to(tmp_path / "own")

    monkeypatch.setattr(ge, "generate_script", lambda *a, **k: "Own take, made here.")
    monkeypatch.setattr(ge, "synthesize", slow_voice)
    _run(ge, monkeypatch)
    audio = b"other audio" if other_is_later else b"own audio, longer"
    assert s3.get_object(Bucket=BUCKET, Key=f"episodes/{STEM}.mp3")["Body"].read() == audio
    assert f'length="{len(audio)}"' in s3.get_object(Bucket=BUCKET, Key="feed.xml")["Body"].read().decode()
    kept = json.loads(s3.get_object(Bucket=BUCKET, Key=f"archive/{STEM}.json")["Body"].read())
    assert kept["script"].startswith("Take of the other" if other_is_later else "Own take")


@mock_aws
def test_an_episode_of_the_typescript_version_keeps_its_sound_and_place_in_the_feed(env, monkeypatch):  # noqa: F811
    ge, _, calls = env
    s3 = _bucket()
    name = f"{STEM}-0123456789abcdef.mp3"
    episode = {"date": DATE, "edition": "am", "generated_at": "2026-05-14T12:00:00Z", "title": None,
               "script": "Made by the other version.", "script_file": f"{STEM}.md", "audio_file": name, "audio_bytes": 5}
    s3.put_object(Bucket=BUCKET, Key=f"episodes/{name}", Body=b"sound")
    s3.put_object(Bucket=BUCKET, Key=f"archive/{STEM}.json", Body=json.dumps(episode).encode())
    _run(ge, monkeypatch, "--publish-only")
    _run(ge, monkeypatch)
    assert calls == []
    feed = s3.get_object(Bucket=BUCKET, Key="feed.xml")["Body"].read().decode()
    assert f'episodes/{name}" length="5"' in feed
    assert (_config.EPISODES_DIR / name).read_bytes() == b"sound"


@mock_aws
@pytest.mark.parametrize("name", [f"{STEM}.json", "2026-05-13-am.mp3", f"{STEM}-0123456789abcdef.mp3.mp3"])
def test_a_wrong_sound_name_in_the_archive_writes_over_no_other_file(env, name):  # noqa: F811
    s3 = _bucket()
    episode = {"date": DATE, "edition": "am", "generated_at": "2026-05-14T12:00:00Z", "title": None,
               "script": "Made.", "audio_file": name}
    s3.put_object(Bucket=BUCKET, Key=f"archive/{STEM}.json", Body=json.dumps(episode).encode())
    for stem in (Path(name).stem, STEM):
        s3.put_object(Bucket=BUCKET, Key=f"episodes/{stem}.mp3", Body=b"sound")
    archive.restore({"s3_bucket": BUCKET, "s3_region": "us-east-1"})
    assert [path.name for path in _config.EPISODES_DIR.iterdir()] == [f"{STEM}.json"]
    assert json.loads((_config.EPISODES_DIR / f"{STEM}.json").read_text())["audio_file"] == name


@mock_aws
def test_an_archive_that_cannot_be_read_stops_the_run_before_it_pays(env, monkeypatch):  # noqa: F811
    ge, _, calls = env  # no bucket at all
    with pytest.raises(Exception, match="NoSuchBucket"):
        _run(ge, monkeypatch, date=DATE)
    assert calls == []


@mock_aws
def test_episodes_from_before_the_archive_go_into_it_and_nothing_else_does(env, monkeypatch):  # noqa: F811
    ge, _, _ = env
    s3 = _bucket()
    _run(ge, monkeypatch)
    s3.delete_object(Bucket=BUCKET, Key=f"archive/{STEM}.json")
    (_config.EPISODES_DIR / f"{STEM}.llm_decision.json").write_text('{"model": "m"}')
    (_config.EPISODES_DIR / "2026-05-13-am.json").write_text("")
    (_config.EPISODES_DIR / "2026-05-12.json").write_text(
        json.dumps({"date": "2026-05-12", "audio_file": "2026-05-12.mp3"}, indent=2)
    )
    (_config.EPISODES_DIR / "2026-05-12.mp3").write_bytes(b"old audio, without a script")
    _run(ge, monkeypatch, "--publish-only")
    kept = s3.list_objects_v2(Bucket=BUCKET, Prefix="archive/")["Contents"]
    assert [o["Key"] for o in kept] == ["archive/2026-05-12.json", f"archive/{STEM}.json"]

    (_config.EPISODES_DIR / "2026-05-13-am.json").unlink()
    before = _files()
    for folder in (_config.EPISODES_DIR, _config.SCRIPTS_DIR):
        shutil.rmtree(folder)
    _run(ge, monkeypatch, "--publish-only")
    assert _files() == {k: v for k, v in before.items() if "llm_decision" not in k}


@mock_aws
def test_a_later_published_take_replaces_an_earlier_one_in_the_archive(env, monkeypatch, tmp_path):  # noqa: F811
    """At the upgrade, the machine with the older take may run first."""
    ge, _, _ = env
    s3 = _bucket()
    _run(ge, monkeypatch)
    older = s3.get_object(Bucket=BUCKET, Key=f"archive/{STEM}.json")["Body"].read()
    _next_take(ge, monkeypatch, "A new take.", b"new audio")
    _run(ge, monkeypatch, "--force")
    newer = s3.get_object(Bucket=BUCKET, Key=f"archive/{STEM}.json")["Body"].read()
    s3.put_object(Bucket=BUCKET, Key=f"archive/{STEM}.json", Body=older)
    _run(ge, monkeypatch)
    assert s3.get_object(Bucket=BUCKET, Key=f"archive/{STEM}.json")["Body"].read() == newer


@mock_aws
def test_a_waiting_take_never_gets_the_audio_of_the_published_one(env, monkeypatch):  # noqa: F811
    ge, _, calls = env
    _bucket()
    _run(ge, monkeypatch)
    (_config.SCRIPTS_DIR / f"{STEM}.md").write_text("A new take.")
    path = _config.EPISODES_DIR / f"{STEM}.json"
    later = {"generated_at": "2099-01-01T00:00:00+00:00", "published_at": None}
    path.write_text(json.dumps(json.loads(path.read_text()) | later))
    path.with_suffix(".mp3").unlink()
    _run(ge, monkeypatch)
    assert calls == ["llm", "tts"] * 2  # made again, not published with the wrong voice


@mock_aws
def test_a_run_beside_another_one_of_either_version_stops_before_it_pays(env, monkeypatch):  # noqa: F811
    ge, _, calls = env
    _bucket()
    with socket.socket(socket.AF_UNIX) as other:
        other.bind(f"\0morning-signal {BUCKET}/feed.xml")  # as src/publish.ts names it
        with pytest.raises(RuntimeError, match="another run is at work"):
            _run(ge, monkeypatch)
    assert calls == []
    _run(ge, monkeypatch)
    assert calls != []
