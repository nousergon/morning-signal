"""The bucket's ``archive/``: every script and every metadata file, which no reader of the feed needs.

The feed is made from them, and they were on one machine only. So a new or half-copied data folder fills
itself from the bucket at the start of the next publishing run.
"""

from __future__ import annotations

import hashlib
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


def _kept(s3, bucket: str, prefix: str) -> list[tuple[Path, str, dict[str, str]]]:
    """Folder, file ending and what the archive has of it (key: checksum). Scripts first: the metadata file
    is what makes an episode exist."""
    folders = []
    for folder, suffix in ((_config.SCRIPTS_DIR, ".md"), (_config.EPISODES_DIR, ".json")):
        pages = s3.get_paginator("list_objects_v2").paginate(Bucket=bucket, Prefix=f"{prefix}archive/{folder.name}/")
        have = {o["Key"]: o["ETag"].strip('"') for page in pages for o in page.get("Contents", [])}
        folders.append((folder, suffix, {k: v for k, v in have.items() if k.endswith(suffix)}))
    return folders


def _fetch(s3, bucket: str, key: str, path: Path) -> None:
    """Whole or not at all."""
    part = path.with_name(f".{path.name}.tmp")
    s3.download_file(bucket, key, str(part))
    os.replace(part, path)
    log.info(f"  <- s3://{bucket}/{key}")


def restore(config: dict) -> None:
    """Fetch each file that this machine lacks. A file that is here is never touched."""
    s3, bucket, prefix = _place(config)
    for folder, _, have in _kept(s3, bucket, prefix):
        for key in have:
            path = folder / Path(key).name
            if not path.exists():
                _fetch(s3, bucket, key, path)
    # The feed names the size of the audio.
    for metadata in shown_episodes(config, _config.EPISODES_DIR)[0]:
        audio = metadata.with_suffix(".mp3")
        if audio.exists():
            continue
        try:
            _fetch(s3, bucket, f"{prefix}episodes/{audio.name}", audio)
        except Exception as exc:  # noqa: BLE001 — never published: the feed check names what readers would lose
            if not _is_missing(exc):
                raise


def keep(config: dict) -> None:
    """Upload each script and metadata file that the archive lacks or has in another version."""
    s3, bucket, prefix = _place(config)
    for folder, suffix, have in _kept(s3, bucket, prefix):
        for path in sorted(folder.glob(f"[!.]*{suffix}")):
            key, body = f"{prefix}archive/{folder.name}/{path.name}", path.read_bytes()
            if have.get(key) != hashlib.md5(body, usedforsecurity=False).hexdigest():
                s3.put_object(Bucket=bucket, Key=key, Body=body)
                log.info(f"  -> s3://{bucket}/{key}")
