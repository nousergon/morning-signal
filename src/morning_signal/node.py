"""Starts the TypeScript version, which comes in this package as one file, with the ffmpeg that comes with it too."""

import os
import shutil
import sys
from pathlib import Path

import imageio_ffmpeg


def main() -> None:
    node = shutil.which("node-24") or shutil.which("node")
    if not node:
        sys.exit("morning-signal: Node.js 24 is not installed")
    os.environ["FFMPEG"] = imageio_ffmpeg.get_ffmpeg_exe()
    os.execv(node, [node, str(Path(__file__).with_name("app.mjs")), *sys.argv[1:]])
