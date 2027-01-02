"""The bucket's ``archive/``: the home of every published episode's script and metadata.

The feed is made from them, and they were on one machine only. ``archive/<episode>.json`` holds both, so
that no reader ever sees half an episode. The local ``episodes/`` and ``scripts/`` are a working copy:
each publishing run makes them equal to the archive, except for a take that was made later and still
waits for its publication.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
from pathlib import Path

from morning_signal import config as _config
from morning_signal.aws import _aws_client
from morning_signal.feed import is_sound_of, shown_episodes

log = logging.getLogger("morning-signal")


def _place(config: dict) -> tuple[object, str, str]:
    prefix = config.get("s3_prefix", "").strip("/")
    client = _aws_client("s3", region_name=config.get("s3_region", "us-west-2"))
    return client, config["s3_bucket"], f"{prefix}/" if prefix else ""


def _have(s3, bucket: str, folder: str, suffix: str) -> dict[str, dict]:
    """Episode: what the bucket's list says of its file in this folder."""
    pages = s3.get_paginator("list_objects_v2").paginate(Bucket=bucket, Prefix=folder)
    return {Path(o["Key"]).stem: o for page in pages for o in page.get("Contents", []) if o["Key"].endswith(suffix)}


def _script(stem: str) -> str:
    """Empty for an old episode that never had one."""
    path = _config.SCRIPTS_DIR / f"{stem}.md"
    return path.read_text() if path.exists() else ""


def _local(path: Path) -> dict | None:
    """The episode as this machine has it, or None: no file, a damaged one, or no episode."""
    try:
        meta = json.loads(path.read_text())
        script = _script(path.stem)
    except (OSError, ValueError):
        return None
    return {**meta, "script": script} if isinstance(meta, dict) and meta.get("audio_file") else None


def _body(episode: dict) -> bytes:
    return json.dumps(episode, indent=2).encode()


def _take(episode: dict | None) -> tuple[str, bool]:
    """Orders the takes of one episode: a later one is newer, and published is newer than waiting."""
    if not episode:
        return "", False
    return episode.get("generated_at") or "", "published_at" not in episode or bool(episode["published_at"])


def _write(path: Path, text: str) -> None:
    """Whole or not at all."""
    part = path.with_name(f".{path.name}.tmp")
    part.write_text(text)
    os.replace(part, path)


def restore(config: dict) -> None:
    """Make this machine's published episodes equal to the archive's."""
    s3, bucket, prefix = _place(config)
    for stem, listed in _have(s3, bucket, f"{prefix}archive/", ".json").items():
        key, etag = listed["Key"], listed["ETag"].strip('"')
        path = _config.EPISODES_DIR / f"{stem}.json"
        local = _local(path)
        if local and hashlib.md5(_body(local), usedforsecurity=False).hexdigest() == etag:
            continue
        try:
            kept = json.loads(s3.get_object(Bucket=bucket, Key=key)["Body"].read())
            script, take = kept["script"], _take(kept)
        except (ValueError, KeyError, TypeError) as exc:
            raise ValueError(f"s3://{bucket}/{key} is damaged: no JSON object with a script") from exc
        if local == kept:
            continue
        if _take(local) > take:
            if _take(local)[1] and local["script"]:  # else it waits, and goes there once it is published
                s3.put_object(Bucket=bucket, Key=key, Body=_body(local))
            continue
        log.info(f"  <- s3://{bucket}/{key}")
        if _take(local)[0] != take[0]:
            path.with_suffix(".mp3").unlink(missing_ok=True)  # of another take: fetched below
        shown = _config.SCRIPTS_DIR / f"{stem}.md"
        if script:
            _write(shown, script)
        else:
            shown.unlink(missing_ok=True)  # taken back in the archive
        _write(path, json.dumps({k: v for k, v in kept.items() if k != "script"}, indent=2))
    # The feed names the size of the audio, so a copy of another size is a damaged one.
    audios = _have(s3, bucket, f"{prefix}episodes/", ".mp3")
    for metadata in shown_episodes(config, _config.EPISODES_DIR)[0]:
        episode = _local(metadata)
        if not episode or not _take(episode)[1]:  # the bucket's audio is of a published take
            continue
        # By the name in the entry, but only one that can be this episode's: it becomes a local path.
        audio = _config.EPISODES_DIR / Path(episode["audio_file"]).name
        listed = audios.get(audio.stem)
        if not listed or not is_sound_of(metadata.stem, audio.name):
            continue
        if not audio.exists() or audio.stat().st_size != listed["Size"]:
            part = audio.with_name(f".{audio.name}.tmp")
            s3.download_file(bucket, listed["Key"], str(part))
            os.replace(part, audio)


def keep(config: dict, stem: str, meta: dict) -> None:
    """Archive one episode that was just published, before this machine calls it so: a failed upload
    leaves it waiting, and the next run repeats it."""
    s3, bucket, prefix = _place(config)
    episode = {**meta, "script": _script(stem)}
    s3.put_object(Bucket=bucket, Key=f"{prefix}archive/{stem}.json", Body=_body(episode))


def keep_rest(config: dict) -> None:
    """Archive the published episodes that the archive lacks: those from before it existed."""
    s3, bucket, prefix = _place(config)
    have = _have(s3, bucket, f"{prefix}archive/", ".json")
    for path in _config.EPISODES_DIR.glob("*.json"):
        episode = _local(path)
        if episode and path.stem not in have and _take(episode)[1]:
            episode.pop("script")
            keep(config, path.stem, episode)
