"""TTS engines (Polly + Google Chirp3 HD) + chunking + ffmpeg speed adjust.

``synthesize()`` is the engine-agnostic entry point — it dispatches to the
engine named in ``config['tts']['engine']`` (default ``"polly"`` for
back-compat). Google Chirp3 HD (voice ``en-US-Chirp3-HD-Leda``) is the
custom-podcast product voice chosen 2026-05-29; see
``private/custom-podcast-app-business-plan-260529.md``.
"""

from __future__ import annotations

import logging
import re
import subprocess
from pathlib import Path

import imageio_ffmpeg
from krepis.http_retry import (
    call_with_retry,
    is_transient_boto_error,
    is_transient_google_error,
)

from morning_signal.aws import _aws_client

log = logging.getLogger("morning-signal")

# Outer retry budget for TTS provider calls. Google Cloud's gRPC client retries
# transient errors internally, but when that budget exhausts (503 blips during
# Chirp3 HD synthesis — 2026-07-05 AM) the episode still dies unless we retry
# at the chunk level with a longer backoff via krepis.call_with_retry.
_TTS_MAX_ATTEMPTS = 5
_TTS_BACKOFF_BASE = 2.0
_TTS_BACKOFF_CAP = 60.0


def _is_transient_tts_error(exc: BaseException) -> bool:
    """Provider-side blips worth a bounded retry — not auth / 400-class."""
    return is_transient_google_error(exc) or is_transient_boto_error(exc)


def synthesize(script: str, output_path: Path, config: dict) -> None:
    """Render ``script`` to ``output_path`` via the configured TTS engine.

    Reads ``config['tts']['engine']`` (``"polly"`` | ``"google"``), defaulting
    to ``"polly"`` so existing configs are unchanged. Raises on an unknown
    engine rather than silently falling back — a typo'd engine must fail loud,
    not quietly ship the wrong voice.
    """
    engine = str(config.get("tts", {}).get("engine", "polly")).lower()
    engines = {"polly": tts_polly, "google": tts_google}
    fn = engines.get(engine)
    if fn is None:
        raise ValueError(f"Unknown tts.engine={engine!r}; expected one of {sorted(engines)}")
    fn(script, output_path, config)


def tts_polly(script: str, output_path: Path, config: dict) -> None:
    """Synthesize speech via Amazon Polly. Uses existing AWS credentials."""
    tts_cfg = config.get("tts", {})
    voice_id = tts_cfg.get("polly_voice", "Matthew")
    engine = tts_cfg.get("polly_engine", "neural")
    region = config.get("s3_region", "us-west-2")

    polly = _aws_client("polly", region_name=region)
    log.info(f"TTS: Polly engine={engine}, voice={voice_id}")

    # Polly limit: 3000 chars per request for neural engine
    max_chunk = 2900
    chunks = _chunk_text(script, max_chunk)
    log.info(f"Splitting into {len(chunks)} chunks...")

    temp_files = []
    for i, chunk in enumerate(chunks):
        resp = call_with_retry(
            lambda c=chunk: polly.synthesize_speech(
                Text=c,
                OutputFormat="mp3",
                VoiceId=voice_id,
                Engine=engine,
            ),
            is_retryable=_is_transient_tts_error,
            max_attempts=_TTS_MAX_ATTEMPTS,
            backoff_base=_TTS_BACKOFF_BASE,
            backoff_cap=_TTS_BACKOFF_CAP,
            label=f"Polly chunk {i + 1}/{len(chunks)}",
            logger=log,
        )
        temp_path = output_path.parent / f"_chunk_{i:03d}.mp3"
        with open(temp_path, "wb") as f:
            f.write(resp["AudioStream"].read())
        temp_files.append(temp_path)
        log.info(f"  Chunk {i + 1}/{len(chunks)} done")

    if len(temp_files) == 1:
        temp_files[0].rename(output_path)
    else:
        _concat_mp3s(temp_files, output_path)
        for f in temp_files:
            f.unlink(missing_ok=True)

    speed = tts_cfg.get("speed", 1.0)
    if speed != 1.0:
        _adjust_speed(output_path, speed)

    log.info(f"Audio: {output_path.name} ({output_path.stat().st_size / 1024:.0f} KB)")


def tts_google(script: str, output_path: Path, config: dict) -> None:
    """Synthesize speech via Google Cloud TTS (Chirp3 HD).

    Credentials come from the GOOGLE_APPLICATION_CREDENTIALS service-account
    key (local) or the instance/Workload-Identity context (deployed). Voice is
    config-driven; all Chirp3 HD voices are billed identically (1M chars/mo
    free), so voice is pure preference.
    """
    try:
        from google.cloud import texttospeech as gtts  # optional extra
    except ImportError as e:
        raise ImportError(
            "tts.engine='google' requires the google extra — run: pip install 'morning-signal[google]'"
        ) from e

    tts_cfg = config.get("tts", {})
    voice_name = tts_cfg.get("google_voice", "en-US-Chirp3-HD-Leda")
    language = tts_cfg.get("google_language", "en-US")

    client = gtts.TextToSpeechClient()
    voice = gtts.VoiceSelectionParams(language_code=language, name=voice_name)
    audio_cfg = gtts.AudioConfig(audio_encoding=gtts.AudioEncoding.MP3)
    log.info(f"TTS: Google Chirp3 HD voice={voice_name}")

    # Two independent Chirp3 HD limits: a 5000-byte *per-request* cap (handled by
    # the 4500 chunk size) AND an internal *per-sentence* cap — a single sentence
    # over the cap is rejected with `400 ... sentences that are too long`,
    # regardless of request size. So we also pre-split any oversized sentence at
    # clause/word boundaries. Default 400 chars sits well under the ~500-char
    # failure zone (a 570-char run-on broke the 2026-06-22 AM run).
    max_sentence = int(tts_cfg.get("google_max_sentence_chars", 400))
    chunks = _chunk_text(script, 4500, max_sentence_len=max_sentence)
    log.info(f"Splitting into {len(chunks)} chunks...")

    temp_files = []
    for i, chunk in enumerate(chunks):
        resp = call_with_retry(
            lambda c=chunk: client.synthesize_speech(
                input=gtts.SynthesisInput(text=c), voice=voice, audio_config=audio_cfg
            ),
            is_retryable=_is_transient_tts_error,
            max_attempts=_TTS_MAX_ATTEMPTS,
            backoff_base=_TTS_BACKOFF_BASE,
            backoff_cap=_TTS_BACKOFF_CAP,
            label=f"Google TTS chunk {i + 1}/{len(chunks)}",
            logger=log,
        )
        temp_path = output_path.parent / f"_gchunk_{i:03d}.mp3"
        temp_path.write_bytes(resp.audio_content)
        temp_files.append(temp_path)
        log.info(f"  Chunk {i + 1}/{len(chunks)} done")

    if len(temp_files) == 1:
        temp_files[0].rename(output_path)
    else:
        _concat_mp3s(temp_files, output_path)
        for f in temp_files:
            f.unlink(missing_ok=True)

    speed = tts_cfg.get("speed", 1.0)
    if speed != 1.0:
        _adjust_speed(output_path, speed)

    log.info(f"Audio: {output_path.name} ({output_path.stat().st_size / 1024:.0f} KB)")


def _split_oversized_sentence(sentence: str, max_len: int) -> list[str]:
    """Break a single sentence longer than ``max_len`` into shorter fragments.

    Google Chirp3 HD rejects any individual sentence over an internal length cap
    with ``400 ... sentences that are too long`` — independent of the 5000-byte
    per-request limit, so byte-level chunking alone can't prevent it. We split at
    clause boundaries (comma / semicolon / colon / standalone dash) first and
    fall back to word boundaries, then terminate each fragment with a period so
    the engine reads them as complete sentences. Sentences already within the cap
    pass through untouched (Polly and most prose never trigger this).
    """
    if len(sentence) <= max_len:
        return [sentence]

    # Reserve one char so a fragment + appended terminator still fits max_len.
    budget = max_len - 1
    parts = re.split(r"(?<=[,;:])\s+|\s+[—–-]\s+", sentence)
    frags: list[str] = []
    current = ""
    for part in parts:
        part = part.strip()
        if not part:
            continue
        if len(part) > budget:
            # A single clause is still too long → pack it word-by-word.
            if current:
                frags.append(current)
                current = ""
            word_cur = ""
            for word in part.split():
                if word_cur and len(word_cur) + len(word) + 1 > budget:
                    frags.append(word_cur)
                    word_cur = word
                else:
                    word_cur = f"{word_cur} {word}" if word_cur else word
            if word_cur:
                frags.append(word_cur)
        elif current and len(current) + len(part) + 1 > budget:
            frags.append(current)
            current = part
        else:
            current = f"{current} {part}" if current else part
    if current:
        frags.append(current)

    out = []
    for f in frags:
        f = f.rstrip(" ,;:—–-")
        if not f:
            continue
        out.append(f if f[-1] in ".!?" else f"{f}.")
    return out or [sentence]


def _chunk_text(text: str, max_len: int, max_sentence_len: int | None = None) -> list[str]:
    sentences = re.split(r"(?<=[.!?])\s+", text)
    if max_sentence_len:
        expanded: list[str] = []
        for s in sentences:
            expanded.extend(_split_oversized_sentence(s, max_sentence_len))
        sentences = expanded
    chunks, current = [], ""
    for s in sentences:
        if len(current) + len(s) + 1 > max_len and current:
            chunks.append(current.strip())
            current = s
        else:
            current = f"{current} {s}" if current else s
    if current.strip():
        chunks.append(current.strip())
    return chunks


def _concat_mp3s(files: list[Path], output: Path) -> None:
    with open(output, "wb") as out:
        for f in files:
            out.write(f.read_bytes())


def _adjust_speed(path: Path, speed: float, *, attempts: int = 3) -> None:
    """Change playback speed without altering pitch using ffmpeg atempo filter.

    Retries with krepis full-jitter backoff: the production host is memory-
    constrained (~916 MB, shared with other services), and under transient memory
    pressure the static ffmpeg build has been observed to thrash on swap for ~50 s
    and then ``abort()`` (SIGABRT) on a failed allocation — killing the whole
    episode at the very last step (2026-05-30 Sat AM). A bounded retry rides out
    the transient pressure; on final failure we raise loud and surface ffmpeg's
    captured stderr (which ``check=True`` otherwise swallows).
    """
    log.info(f"Adjusting speed to {speed}x...")
    tmp = path.with_suffix(".tmp.mp3")
    cmd = [imageio_ffmpeg.get_ffmpeg_exe(), "-y", "-i", str(path), "-filter:a", f"atempo={speed}", "-vn", str(tmp)]

    def _run_ffmpeg() -> None:
        try:
            subprocess.run(cmd, capture_output=True, check=True)
        except subprocess.CalledProcessError:
            tmp.unlink(missing_ok=True)
            raise

    try:
        call_with_retry(
            _run_ffmpeg,
            is_retryable=lambda exc: isinstance(exc, subprocess.CalledProcessError),
            max_attempts=attempts,
            backoff_base=2.0,
            backoff_cap=30.0,
            label="ffmpeg atempo",
            logger=log,
        )
    except subprocess.CalledProcessError as e:
        stderr = (e.stderr or b"").decode("utf-8", "replace").strip()
        tail = "\n".join(stderr.splitlines()[-8:])
        log.error(
            f"ffmpeg atempo failed after {attempts} attempts (rc={e.returncode}). "
            f"stderr tail:\n{tail}"
        )
        raise

    tmp.replace(path)
    log.info(f"Speed adjusted to {speed}x")
