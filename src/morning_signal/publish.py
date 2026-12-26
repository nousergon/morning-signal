"""Upload episodes + feed.xml + artwork to S3."""

from __future__ import annotations

import logging
from pathlib import Path

from morning_signal import config as _config
from morning_signal.aws import _aws_client
from morning_signal.feed import feed_losses, generate_feed
from morning_signal.watchdog import _is_missing, feed_key

log = logging.getLogger("morning-signal")


class FeedLoss(Exception):
    """The new feed would take something from its readers, or the live one can't be read to tell."""


def _refuse_loss(s3, config: dict, feed_xml: str, fresh_uploads: set) -> None:
    """Raise :class:`FeedLoss` if anything in ``feed_xml`` is missing or smaller than in the live feed.

    The feed is made from the local folders alone, so a folder that was lost or half copied would
    replace a full feed with a short one.
    """
    bucket, key = config["s3_bucket"], feed_key(config)
    try:
        live = s3.get_object(Bucket=bucket, Key=key)["Body"].read()
    except Exception as exc:  # noqa: BLE001 — a first feed has nothing to lose; the rest is a refusal
        if _is_missing(exc):
            return
        # AWS's own message names the account and the role.
        code = getattr(exc, "response", {}).get("Error", {}).get("Code") or type(exc).__name__
        raise FeedLoss(f"nothing published: can't read s3://{bucket}/{key} ({code})") from None
    try:
        losses = feed_losses(config, _config.EPISODES_DIR, live, feed_xml, fresh_uploads)
    except (SyntaxError, ValueError) as exc:  # ET.ParseError is a SyntaxError
        raise FeedLoss(f"nothing published: s3://{bucket}/{key} is not a readable feed: {exc}") from exc
    if losses:
        raise FeedLoss(
            f"nothing published: the feed would lose {len(losses)}: {'; '.join(losses)}. Put the files back in "
            f"{_config.EPISODES_DIR} and {_config.SCRIPTS_DIR}. If the change is intended, run once "
            f"with --publish-only --force."
        )


def publish_to_s3(config: dict, fresh_uploads: set | None = None, allow_loss: bool = False) -> None:
    """Upload episodes + feed.xml + artwork to S3. Before the first upload, refuse a feed in
    which something is missing or smaller than in the live one, unless ``allow_loss``.

    fresh_uploads is a set of MP3 filenames that wait for their publication
    and must always be uploaded (overwriting any existing S3 object). HEAD-skip
    only applies to historical MP3s not in this set.
    """
    fresh_uploads = fresh_uploads or set()
    bucket = config["s3_bucket"]
    region = config.get("s3_region", "us-west-2")
    prefix = config.get("s3_prefix", "").strip("/")
    if prefix:
        prefix += "/"

    s3 = _aws_client("s3", region_name=region)

    def upload(local_path: Path, s3_key: str, content_type: str):
        log.info(f"  -> s3://{bucket}/{s3_key}")
        s3.upload_file(
            str(local_path), bucket, s3_key,
            ExtraArgs={"ContentType": content_type},
        )

    feed_xml = generate_feed(config, _config.EPISODES_DIR, config["base_url"])
    if not allow_loss:
        _refuse_loss(s3, config, feed_xml, fresh_uploads)

    log.info(f"Publishing to s3://{bucket}/{prefix}...")

    # Upload episode MP3s. Fresh-this-run files always overwrite; older files
    # HEAD-skip if S3 already has them (avoids re-uploading the back-catalog
    # on every run).
    for mp3 in sorted(_config.EPISODES_DIR.glob("*.mp3")):
        s3_key = f"{prefix}episodes/{mp3.name}"
        if mp3.name in fresh_uploads:
            log.info(f"  ~~ {mp3.name} (fresh — overwriting)")
            upload(mp3, s3_key, "audio/mpeg")
            continue
        try:
            s3.head_object(Bucket=bucket, Key=s3_key)
            log.info(f"  == {mp3.name} (already uploaded)")
        except s3.exceptions.ClientError:
            upload(mp3, s3_key, "audio/mpeg")

    # Upload artwork
    for ext in ("jpg", "jpeg", "png"):
        art = Path.cwd() / f"artwork.{ext}"
        if art.exists():
            ct = "image/jpeg" if ext in ("jpg", "jpeg") else "image/png"
            upload(art, f"{prefix}{art.name}", ct)
            break

    _config.FEED_FILE.write_text(feed_xml)
    upload(_config.FEED_FILE, f"{prefix}feed.xml", "application/rss+xml")

    feed_url = f"{config['base_url'].rstrip('/')}/{prefix}feed.xml"
    log.info(f"Feed URL: {feed_url}")
    log.info("Publish complete.")
