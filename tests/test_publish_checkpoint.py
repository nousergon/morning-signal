"""Generation and verified delivery are separate checkpoints (alpha-engine-config-I12901).

A failure at any publish cut point (MP3 upload, feed upload, verification)
leaves the episode `generated`; the next ordinary run resumes publication
from the existing audio with no LLM or TTS call. Only a verified feed
delivery dedups. The watchdog treats a fresh MP3 behind a feed that lacks
the episode as unhealthy.
"""

from __future__ import annotations

import json
import os
import sys
from contextlib import nullcontext
from pathlib import Path

import boto3
import pytest
from moto import mock_aws

from morning_signal import config as _config
from morning_signal import problems
from morning_signal import publish as _publish
from morning_signal import watchdog

REGION = "us-west-2"
BUCKET = "test-bucket"
DATE, EDITION = "2026-05-14", "am"
STEM = f"{DATE}-{EDITION}"


@pytest.fixture
def env(monkeypatch, tmp_path, fresh_ge_module, sample_config):
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "testing")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "testing")
    monkeypatch.setenv("AWS_SESSION_TOKEN", "testing")
    monkeypatch.setenv("AWS_DEFAULT_REGION", REGION)
    cfg = tmp_path / "config.yaml"
    cfg.write_text(json.dumps(sample_config))
    monkeypatch.setattr(_config, "CONFIG_FILE", cfg)
    monkeypatch.setattr(_config, "FEED_FILE", tmp_path / "feed.xml")
    monkeypatch.chdir(tmp_path)  # no artwork in cwd

    calls: list[str] = []

    def fake_script(*a, **kw):
        calls.append("llm")
        return "Today's briefing."

    def fake_tts(script, audio_path, config):
        calls.append("tts")
        Path(audio_path).write_bytes(b"\xff\xfb" * 512)

    monkeypatch.setattr(fresh_ge_module, "generate_script", fake_script)
    monkeypatch.setattr(fresh_ge_module, "synthesize", fake_tts)
    return fresh_ge_module, sample_config, calls


def _bucket():
    s3 = boto3.client("s3", region_name=REGION)
    s3.create_bucket(Bucket=BUCKET, CreateBucketConfiguration={"LocationConstraint": REGION})
    return s3


def _run(ge, monkeypatch, *flags, date=DATE):
    monkeypatch.setattr(sys, "argv", ["generate_episode.py", "--date", date, "--edition", EDITION, *flags])
    ge.main()


def _meta(ge):
    return json.loads((_config.EPISODES_DIR / f"{STEM}.json").read_text())


def _mp3_upload_fails(*a, **kw):
    raise RuntimeError("S3 PutObject failed")


def _mp3_uploads_then_feed_fails(config, fresh_uploads=None, **kw):
    s3 = boto3.client("s3", region_name=REGION)
    for name in fresh_uploads or ():
        s3.upload_file(str(_config.EPISODES_DIR / name), BUCKET, f"episodes/{name}")
    raise RuntimeError("feed.xml upload failed")


def _publishes_nothing(config, fresh_uploads=None, **kw):
    return None  # "succeeds" but the feed never moves: verification must catch it


@mock_aws
@pytest.mark.parametrize("cut", [_mp3_upload_fails, _mp3_uploads_then_feed_fails, _publishes_nothing])
def test_failed_delivery_resumes_on_the_next_ordinary_run_without_llm_or_tts(env, monkeypatch, cut):
    ge, config, calls = env
    _bucket()
    monkeypatch.setattr(ge, "publish_to_s3", cut)
    with pytest.raises(Exception):
        _run(ge, monkeypatch)
    assert calls == ["llm", "tts"]
    assert _meta(ge)["published_at"] is None
    assert ge._episode_state(DATE, EDITION) == "generated"
    assert ge._episode_state(DATE, EDITION) != "published"

    # Ordinary retry: real publish, no regeneration.
    monkeypatch.setattr(ge, "publish_to_s3", _publish.publish_to_s3)
    _run(ge, monkeypatch)
    assert calls == ["llm", "tts"]
    meta = _meta(ge)
    assert meta["published_at"] and meta["published_enclosure"].endswith(f"/episodes/{STEM}.mp3")
    watchdog.check_feed_delivers(config, DATE, EDITION)

    # Fully verified delivery dedups: no publish attempt at all.
    monkeypatch.setattr(ge, "publish_to_s3", lambda *a, **kw: calls.append("publish"))
    _run(ge, monkeypatch)
    assert calls == ["llm", "tts"]

    # A feed that lost the episode since then is not success.
    boto3.client("s3", region_name=REGION).delete_object(Bucket=BUCKET, Key="feed.xml")
    with pytest.raises(watchdog.FeedUndelivered):
        _run(ge, monkeypatch)


@mock_aws
def test_no_publish_then_ordinary_run_publishes_the_existing_audio(env, monkeypatch):
    ge, _config_dict, calls = env
    _bucket()
    _run(ge, monkeypatch, "--no-publish")
    assert calls == ["llm", "tts"] and _meta(ge)["published_at"] is None
    _run(ge, monkeypatch, "--no-publish")  # nothing to do; no regeneration
    assert calls == ["llm", "tts"]
    _run(ge, monkeypatch)
    assert calls == ["llm", "tts"] and _meta(ge)["published_at"]


@mock_aws
def test_a_run_with_a_problem_still_publishes_and_exits_3(env, monkeypatch):
    ge, config, calls = env
    _bucket()
    script = ge.generate_script

    def with_problem(*a, **kw):
        problems.report("look at this")
        return script()

    monkeypatch.setattr(ge, "generate_script", with_problem)
    with pytest.raises(SystemExit) as ended:
        _run(ge, monkeypatch)
    assert ended.value.code == 3
    watchdog.check_feed_delivers(config, DATE, EDITION)

    _run(ge, monkeypatch)  # the next run in the same process starts clean, and ends without SystemExit


@mock_aws
@pytest.mark.parametrize("date, flag, floor, short", [
    (DATE, "--no-publish", {"am": 3, "weekend": 0}, True),
    (DATE, "--no-publish", {"am": 2, "weekend": 3}, False),
    ("2026-05-16", "--no-publish", {"am": 0, "weekend": 3}, True),  # a Saturday
    (DATE, "--script-only", {"am": 3}, False),
])
def test_a_script_below_its_floor_is_a_problem(env, monkeypatch, date, flag, floor, short):
    ge, config, _calls = env
    _config.CONFIG_FILE.write_text(json.dumps({**config, "min_script_words": floor}))
    with pytest.raises(SystemExit) if short else nullcontext():
        _run(ge, monkeypatch, flag, date=date)
    assert ["has 2 words, below the 3-word floor" in p for p in problems.reported] == [True] * short


@mock_aws
def test_script_only_still_writes_no_audio_and_publishes_nothing(env, monkeypatch):
    ge, _c, calls = env
    _bucket()
    monkeypatch.setattr(ge, "publish_to_s3", lambda *a, **kw: calls.append("publish"))
    _run(ge, monkeypatch, "--script-only")
    assert calls == ["llm"] and _meta(ge)["audio_file"] is None


@mock_aws
def test_publish_only_verifies_and_checkpoints_a_pending_episode(env, monkeypatch):
    ge, _c, calls = env
    _bucket()
    _run(ge, monkeypatch, "--no-publish")
    _run(ge, monkeypatch, "--publish-only")
    assert calls == ["llm", "tts"] and _meta(ge)["published_at"]


@mock_aws
def test_publish_only_fails_when_the_feed_lacks_the_episode_unless_it_is_a_day_off(env, monkeypatch):
    ge, config, _calls = env
    _bucket()
    with pytest.raises(watchdog.FeedUndelivered):
        _run(ge, monkeypatch, "--publish-only")
    _config.CONFIG_FILE.write_text(json.dumps({**config, "skip_dates": [DATE]}))
    _run(ge, monkeypatch, "--publish-only")


DAYS = ["2026-05-10", "2026-05-11", "2026-05-12"]
#: Under and over the length at which the show notes are cut, with characters of more than one byte.
SCRIPTS = {"short": "Märkte — heute " * 20, "long": "Märkte — heute " * 250}


@pytest.fixture
def live(aws, sample_config, make_episode, monkeypatch, tmp_path):
    """A published feed of three days, each with a script and a title of its own."""
    def make(day: str, **kw):
        make_episode(day, "am", **{"title": f"Morning Signal — all about {day}", "script_text": SCRIPTS["long"], **kw})

    for name, folder in (("EPISODES_DIR", "episodes"), ("SCRIPTS_DIR", "scripts"), ("FEED_FILE", "feed.xml")):
        monkeypatch.setattr(_config, name, tmp_path / folder)
    monkeypatch.chdir(tmp_path)

    def stored():
        listed = s3.list_objects_v2(Bucket=BUCKET)["Contents"]
        return {o["Key"]: s3.get_object(Bucket=BUCKET, Key=o["Key"])["Body"].read() for o in listed}

    with mock_aws():
        s3 = _bucket()
        make(DAYS[0])
        make(DAYS[1], script_text=SCRIPTS["short"])
        make(DAYS[2])
        _publish.publish_to_s3(sample_config)  # no live feed yet: nothing to lose
        yield s3, sample_config, make, stored


@pytest.mark.parametrize("day", DAYS[1:])
@pytest.mark.parametrize("kept", [None, 0, 0.1, 0.5, 0.99])
@pytest.mark.parametrize("file", ["episodes/{}-am.json", "episodes/{}-am.mp3", "scripts/{}-am.md"])
def test_lost_or_cut_file_never_reaches_the_live_feed(live, tmp_path, file, kept, day):
    _s3, config, make, stored = live
    path = tmp_path / file.format(day)
    whole, before = path.read_bytes(), stored()
    path.unlink()
    if kept is not None:
        path.write_bytes(whole[: int(len(whole) * kept)])
    make("2026-05-13")
    today = {"2026-05-13-am.mp3"}
    with pytest.raises(_publish.FeedLoss, match=f"{day}-am.mp3: ") as refused:
        _publish.publish_to_s3(config, fresh_uploads=today)
    assert not [other for other in DAYS if other != day and other in str(refused.value)]
    assert stored() == before  # not even today's audio went up

    # With the file back, a day like any other: one more episode, and the limit drops the oldest. Then today's is
    # made again, and is shorter.
    path.write_bytes(whole)
    limited = {**config, "feed_max_episodes": 3}
    _publish.publish_to_s3(limited, fresh_uploads=today)
    make("2026-05-13", script_text=SCRIPTS["short"], audio_bytes=b"x", title="T")
    _publish.publish_to_s3(limited, fresh_uploads=today)


@pytest.fixture
def published_then_shorter(env, monkeypatch):
    """An episode that is live, and a model and a voice that make a shorter one from now on."""
    ge, _c, _calls = env

    def voice(script, audio_path, config):
        Path(audio_path).write_bytes(script.encode())

    with mock_aws():
        s3 = _bucket()
        monkeypatch.setattr(ge, "synthesize", voice)
        monkeypatch.setattr(ge, "generate_script", lambda *a, **kw: SCRIPTS["long"])
        _run(ge, monkeypatch)
        monkeypatch.setattr(ge, "generate_script", lambda *a, **kw: SCRIPTS["short"])
        yield ge, s3, voice


@pytest.mark.parametrize("flags", [("--force",), ("--force", "--script-only")])
def test_unfinished_remake_never_stops_the_next_day(published_then_shorter, monkeypatch, flags):
    ge, _s3, voice = published_then_shorter
    files = [_config.SCRIPTS_DIR / f"{STEM}.md", *(_config.EPISODES_DIR / f"{STEM}.{e}" for e in ("mp3", "json"))]
    before = [f.read_bytes() for f in files]

    def broken_voice(script, audio_path, config):
        Path(audio_path).write_bytes(b"cut")
        raise RuntimeError("voice failed")

    monkeypatch.setattr(ge, "synthesize", broken_voice)
    if "--script-only" in flags:
        _run(ge, monkeypatch, *flags)
    else:
        with pytest.raises(RuntimeError, match="voice failed"):
            _run(ge, monkeypatch, *flags)
    assert [f.read_bytes() for f in files] == before
    assert (_config.SCRIPTS_DIR / f"{STEM}.md.new").read_text() == SCRIPTS["short"]  # paid for, so kept

    monkeypatch.setattr(ge, "synthesize", voice)
    _run(ge, monkeypatch, date="2026-05-15")
    assert ge._episode_state("2026-05-15", EDITION) == "published"


def test_shorter_remake_whose_publish_failed_goes_out_with_the_next_day(published_then_shorter, monkeypatch):
    ge, s3, _voice = published_then_shorter
    monkeypatch.setattr(ge, "publish_to_s3", _mp3_upload_fails)
    with pytest.raises(RuntimeError, match="PutObject"):
        _run(ge, monkeypatch, "--force")
    monkeypatch.setattr(ge, "publish_to_s3", _publish.publish_to_s3)
    _run(ge, monkeypatch, date="2026-05-15")
    remade = s3.get_object(Bucket=BUCKET, Key=f"episodes/{STEM}.mp3")["Body"].read()
    assert remade == SCRIPTS["short"].encode()  # not the old audio behind the new show notes
    # Published now, so a later loss of its files is refused again.
    assert ge._episode_state(DATE, EDITION) == "published" and ge._episode_state("2026-05-15", EDITION) == "published"


@pytest.mark.parametrize("step", range(5))
def test_interrupted_remake_never_mixes_old_and_new(published_then_shorter, monkeypatch, step):
    """Whatever file move a remake is stopped at, the next day publishes the old episode or the new one, whole."""
    ge, s3, _voice = published_then_shorter
    replace, moves = os.replace, []

    def stopped(source, target):
        if len(moves) == step:
            raise KeyboardInterrupt
        moves.append(target)
        replace(source, target)

    monkeypatch.setattr("morning_signal.episode.os.replace", stopped)
    with pytest.raises(KeyboardInterrupt):
        _run(ge, monkeypatch, "--force", "--no-publish")
    monkeypatch.setattr("morning_signal.episode.os.replace", replace)
    _run(ge, monkeypatch, date="2026-05-15")
    audio = s3.get_object(Bucket=BUCKET, Key=f"episodes/{STEM}.mp3")["Body"].read().decode()
    script = (_config.SCRIPTS_DIR / f"{STEM}.md").read_text()
    # Committed by the second move, the metadata's: before it the old episode stays, from it on the new one is live.
    assert audio == script == SCRIPTS["short" if step > 1 else "long"]
    assert ge._episode_state(DATE, EDITION) == "published" and ge._episode_state("2026-05-15", EDITION) == "published"


def test_unreadable_live_feed_is_replaced_only_on_demand(live):
    s3, config, _make, stored = live
    s3.put_object(Bucket=BUCKET, Key="feed.xml", Body=b"<rss><channel>")
    with pytest.raises(_publish.FeedLoss, match="not a readable feed"):
        _publish.publish_to_s3(config)
    _publish.publish_to_s3(config, allow_loss=True)
    assert b"2026-05-10-am.mp3" in stored()["feed.xml"]


@mock_aws
def test_pending_episode_resumes_after_the_data_directory_moved(env, monkeypatch, tmp_path):
    ge, _c, calls = env
    _bucket()
    _run(ge, monkeypatch, "--no-publish")
    moved = tmp_path / "moved"
    moved.mkdir()
    for name in ("EPISODES_DIR", "SCRIPTS_DIR"):
        monkeypatch.setattr(_config, name, getattr(_config, name).rename(moved / getattr(_config, name).name))
    _run(ge, monkeypatch)
    assert calls == ["llm", "tts"] and _meta(ge)["published_at"]


def test_legacy_metadata_without_the_field_counts_as_published(fresh_ge_module, make_episode):
    make_episode(DATE, EDITION)
    assert fresh_ge_module._episode_state(DATE, EDITION) == "published"


def test_pending_episode_whose_audio_is_gone_is_absent(fresh_ge_module, tmp_episodes_dir, tmp_scripts_dir):
    fresh_ge_module.save_metadata(DATE, EDITION, tmp_scripts_dir / "s.md", tmp_episodes_dir / "gone.mp3")
    assert fresh_ge_module._episode_state(DATE, EDITION) == "absent"


def test_interrupted_metadata_write_keeps_the_previous_file(fresh_ge_module, tmp_episodes_dir, monkeypatch):
    path = tmp_episodes_dir / f"{STEM}.json"
    path.write_text(json.dumps({"audio_file": "/x.mp3", "published_at": None}))

    def crash(*a):
        raise KeyboardInterrupt

    monkeypatch.setattr("morning_signal.episode.os.replace", crash)
    with pytest.raises(KeyboardInterrupt):
        fresh_ge_module._write_meta(path, {"audio_file": "/x.mp3", "published_at": "now"})
    assert json.loads(path.read_text())["published_at"] is None


# --- watchdog: the feed, not just the MP3 ------------------------------------

def _feed(*enclosures: str) -> bytes:
    items = "".join(
        f'<item><title>t</title><enclosure url="{u}" length="1" type="audio/mpeg"/></item>'
        for u in enclosures
    )
    return f'<?xml version="1.0"?><rss version="2.0"><channel>{items}</channel></rss>'.encode()


WD_CONFIG = {"s3_bucket": BUCKET, "s3_region": REGION, "s3_prefix": ""}
URL = f"https://{BUCKET}.s3.{REGION}.amazonaws.com/episodes/{STEM}.mp3"


@pytest.fixture
def aws(monkeypatch):
    from morning_signal import aws as _aws
    for k in ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"):
        monkeypatch.setenv(k, "testing")
    monkeypatch.setenv("AWS_DEFAULT_REGION", REGION)
    monkeypatch.setattr(_aws, "_AWS_SESSION", None)


@mock_aws
@pytest.mark.parametrize("feed, mp3, needle", [
    (None, b"x" * 64, "not found"),
    (b"<rss><channel><item>", b"x" * 64, "well-formed"),
    (_feed(URL.replace(STEM, "2026-05-13-am")), b"x" * 64, "no item"),
    (_feed(URL), b"", "empty"),
    (_feed(URL), None, "not found"),
])
def test_fresh_mp3_with_a_bad_feed_is_unhealthy(aws, feed, mp3, needle):
    s3 = _bucket()
    if mp3 is not None:
        s3.put_object(Bucket=BUCKET, Key=f"episodes/{STEM}.mp3", Body=mp3)
    if feed is not None:
        s3.put_object(Bucket=BUCKET, Key="feed.xml", Body=feed)
    with pytest.raises(watchdog.FeedUndelivered, match=needle):
        watchdog.check_feed_delivers(WD_CONFIG, DATE, EDITION)


@mock_aws
def test_feed_carrying_the_episode_is_healthy(aws):
    s3 = _bucket()
    s3.put_object(Bucket=BUCKET, Key=f"episodes/{STEM}.mp3", Body=b"x" * 64)
    s3.put_object(Bucket=BUCKET, Key="feed.xml", Body=_feed(URL))
    assert watchdog.check_feed_delivers(WD_CONFIG, DATE, EDITION) == URL


def test_corrupt_metadata_is_absent_and_mark_published_ignores_missing(fresh_ge_module, tmp_episodes_dir):
    (tmp_episodes_dir / f"{STEM}.json").write_text("{not json")
    assert fresh_ge_module._episode_state(DATE, EDITION) == "absent"
    fresh_ge_module.mark_published({}, "2099-01-01", "am", "u")  # no metadata: no-op
    assert not (tmp_episodes_dir / "2099-01-01-am.json").exists()


class _Denied(Exception):
    response = {"Error": {"Code": "AccessDenied"}}


class _Client:
    def __init__(self, fail: str):
        self.fail = fail

    def get_object(self, **kw):
        if self.fail == "get":
            raise _Denied("denied")
        return {"Body": type("B", (), {"read": lambda s: _feed(URL)})()}

    def head_object(self, **kw):
        raise _Denied("denied")


@pytest.mark.parametrize("fail", ["get", "head"])
def test_s3_errors_other_than_missing_propagate(monkeypatch, fail):
    from morning_signal import aws as _aws
    monkeypatch.setattr(_aws, "_aws_client", lambda *a, **kw: _Client(fail))
    with pytest.raises(_Denied):
        watchdog.check_feed_delivers(WD_CONFIG, DATE, EDITION)


@mock_aws
def test_prefixed_feed_and_enclosure_are_checked_under_the_prefix(aws):
    s3 = _bucket()
    s3.put_object(Bucket=BUCKET, Key=f"pod/episodes/{STEM}.mp3", Body=b"x" * 64)
    url = URL.replace("/episodes/", "/pod/episodes/")
    s3.put_object(Bucket=BUCKET, Key="pod/feed.xml", Body=_feed(url))
    cfg = dict(WD_CONFIG, s3_prefix="pod/")
    assert watchdog.feed_key(cfg) == "pod/feed.xml"
    assert watchdog.check_feed_delivers(cfg, DATE, EDITION) == url
