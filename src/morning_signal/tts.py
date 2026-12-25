"""Script to audio: split the text, have an engine speak each part, set the speed."""

from __future__ import annotations

import logging
import re
import subprocess
from pathlib import Path
from typing import Callable

import imageio_ffmpeg
from krepis.http_retry import call_with_retry, is_transient_boto_error, is_transient_google_error

from morning_signal.aws import _aws_client

log = logging.getLogger("morning-signal")

# An engine cuts the script to the service's limits and returns the parts with the call that
# speaks one of them.
_Engine = Callable[[str, dict], "tuple[list[str], Callable[[str], bytes]]"]


def _polly(script: str, config: dict) -> tuple[list[str], Callable[[str], bytes]]:
    tts = config.get("tts", {})
    voice, engine = tts.get("polly_voice", "Matthew"), tts.get("polly_engine", "neural")
    client = _aws_client("polly", region_name=config.get("s3_region", "us-west-2"))
    log.info(f"TTS: Polly engine={engine}, voice={voice}")

    def speak(text: str) -> bytes:
        answer = client.synthesize_speech(Text=text, OutputFormat="mp3", VoiceId=voice, Engine=engine)
        return answer["AudioStream"].read()

    return _chunk_text(script, 2900), speak  # Polly takes 3000 characters a call


def _google(script: str, config: dict) -> tuple[list[str], Callable[[str], bytes]]:
    """Google Chirp3 HD. The key comes from GOOGLE_APPLICATION_CREDENTIALS."""
    try:
        from google.cloud import texttospeech as gtts  # optional extra
    except ImportError as e:
        raise ImportError(
            "tts.engine='google' requires the google extra — run: pip install 'morning-signal[google]'"
        ) from e
    tts = config.get("tts", {})
    name = tts.get("google_voice", "en-US-Chirp3-HD-Leda")
    client = gtts.TextToSpeechClient()
    voice = gtts.VoiceSelectionParams(language_code=tts.get("google_language", "en-US"), name=name)
    audio = gtts.AudioConfig(audio_encoding=gtts.AudioEncoding.MP3)
    log.info(f"TTS: Google Chirp3 HD voice={name}")

    def speak(text: str) -> bytes:
        return client.synthesize_speech(
            input=gtts.SynthesisInput(text=text), voice=voice, audio_config=audio
        ).audio_content

    # Two limits: 5000 bytes a call, and about 500 characters a sentence.
    longest = int(tts.get("google_max_sentence_chars", 400))
    return _chunk_text(script, 4500, max_sentence_len=longest), speak


_ENGINES: dict[str, _Engine] = {"polly": _polly, "google": _google}


def synthesize(script: str, output_path: Path, config: dict) -> None:
    """Render ``script`` to ``output_path`` with the engine in ``tts.engine`` (default polly)."""
    tts = config.get("tts", {})
    name = str(tts.get("engine", "polly")).lower()
    if name not in _ENGINES:
        raise ValueError(f"Unknown tts.engine={name!r}; expected one of {sorted(_ENGINES)}")
    parts, speak = _ENGINES[name](script, config)
    audio = b""
    for i, part in enumerate(parts, 1):
        # The services' own clients give up on an outage sooner than an episode should.
        audio += call_with_retry(
            lambda text=part: speak(text),
            is_retryable=lambda exc: is_transient_google_error(exc) or is_transient_boto_error(exc),
            max_attempts=5,
            backoff_base=2.0,
            backoff_cap=60.0,
            label=f"{name} part {i}/{len(parts)}",
            logger=log,
        )
        log.info(f"  Part {i}/{len(parts)} done")
    output_path.write_bytes(audio)
    speed = tts.get("speed", 1.0)
    if speed != 1.0:
        _adjust_speed(output_path, speed)
    log.info(f"Audio: {output_path.name} ({output_path.stat().st_size / 1024:.0f} KB)")


def _split_oversized_sentence(sentence: str, max_len: int) -> list[str]:
    """Break a sentence longer than ``max_len`` at commas, semicolons, colons and dashes, then at
    words. Each fragment ends with a period, so that it is read as a sentence."""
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


def _adjust_speed(path: Path, speed: float, *, attempts: int = 3) -> None:
    """Change the speed and keep the pitch, with ffmpeg.

    ffmpeg can abort when the host is short of memory for a moment, so it is tried again. The
    last failure raises, with ffmpeg's own message in the log.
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
