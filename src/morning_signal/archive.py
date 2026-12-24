"""The bucket's ``archive/``: every script and every metadata file, which no reader of the feed needs.

The feed is made from them, and they were on one machine only. So a new or half-copied data folder fills
itself from the bucket at the start of the next publishing run.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
from pathlib import Path

from morning_signal import config as _config
from morning_signal.aws import _aws_client
from morning_signal.feed import shown_episodes
from morning_signal.watchdog import _is_missing

log = logging.getLogger("morning-signal")


def _place(config: dict) -> tuple[object, str, str]:
    prefix = config.get("s3_prefix", "").strip("/")
    client = _aws_client("s3", region_name=config.get("s3_region", "us-west-2"))
    return client, config["s3_bucket"], f"{prefix}/" if prefix else ""


def _digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _sync(config: dict, upload: bool) -> None:
    """Make the machine and the archive agree, file by file, as optimistic locking does it.

    ``.archive-seen`` holds what both last agreed on: the archive's ETag and the local checksum. So a file
    changed on one side only is copied to the other, and an older machine never writes over a newer
    archive. Changed on both sides: a person must choose. Scripts first: the metadata file is what makes
    an episode exist.
    """
    s3, bucket, prefix = _place(config)
    note = _config.EPISODES_DIR / ".archive-seen"
    seen = json.loads(note.read_text()) if note.exists() else {}

    def agreed(key: str, etag: str, path: Path) -> None:
        seen[key] = [etag, _digest(path)]
        part = note.with_name(f"{note.name}.tmp")
        part.write_text(json.dumps(seen, indent=0))
        os.replace(part, note)

    for folder, suffix in ((_config.SCRIPTS_DIR, ".md"), (_config.EPISODES_DIR, ".json")):
        place = f"{prefix}archive/{folder.name}/"
        pages = s3.get_paginator("list_objects_v2").paginate(Bucket=bucket, Prefix=place)
        have = {o["Key"]: o["ETag"] for page in pages for o in page.get("Contents", []) if o["Key"].endswith(suffix)}
        for key, etag in have.items():
            path = folder / key.removeprefix(place)
            old_etag, old_digest = seen.get(key, (None, None))
            if path.exists() and etag == old_etag:
                continue
            part = _fetch(s3, bucket, key, path)
            if path.exists() and _digest(path) not in (old_digest, _digest(part)):
                part.unlink()
                raise RuntimeError(
                    f"{path} was changed here, and by another machine in the archive. To take the archive's, delete it here."
                )
            if suffix == ".json" and path.exists() and _digest(path) != _digest(part):
                path.with_suffix(".mp3").unlink(missing_ok=True)  # another take: its audio is fetched again
            os.replace(part, path)
            agreed(key, etag, path)
        for path in sorted(folder.glob(f"[!.]*{suffix}")) if upload else ():
            key = f"{place}{path.name}"
            if key not in have or _digest(path) != seen[key][1]:
                etag = s3.put_object(Bucket=bucket, Key=key, Body=path.read_bytes())["ETag"]
                agreed(key, etag, path)
                log.info(f"  -> s3://{bucket}/{key}")


def _fetch(s3, bucket: str, key: str, path: Path) -> Path:
    """The whole file beside its place, so that a cut-off download is never taken for it."""
    part = path.with_name(f".{path.name}.tmp")
    s3.download_file(bucket, key, str(part))
    log.info(f"  <- s3://{bucket}/{key}")
    return part


def restore(config: dict) -> None:
    """Fetch what this machine lacks or has in an older version."""
    _sync(config, upload=False)
    s3, bucket, prefix = _place(config)
    # The feed names the size of the audio.
    for metadata in shown_episodes(config, _config.EPISODES_DIR)[0]:
        audio = metadata.with_suffix(".mp3")
        if audio.exists():
            continue
        try:
            os.replace(_fetch(s3, bucket, f"{prefix}episodes/{audio.name}", audio), audio)
        except Exception as exc:  # noqa: BLE001 — never published: the feed check names what readers would lose
            if not _is_missing(exc):
                raise


def keep(config: dict) -> None:
    """Upload each script and metadata file that the archive lacks or has in an older version."""
    _sync(config, upload=True)
