"""Keeps a second publishing run away while one is at work on this machine."""

from __future__ import annotations

import errno
import socket
import sys
from contextlib import contextmanager


@contextmanager
def alone(name: str):
    """Raise if another process on this machine holds ``name``.

    The name is an abstract Unix socket (Linux): the system gives it to one process, and frees it however
    that one ends. ``src/alone.ts`` takes the same one, so the two versions keep each other away as well.
    """
    if not sys.platform.startswith("linux"):
        yield
        return
    with socket.socket(socket.AF_UNIX) as lock:
        try:
            lock.bind(f"\0{name}")
        except OSError as exc:
            if exc.errno != errno.EADDRINUSE:
                raise
            raise RuntimeError("another run is at work; nothing made") from None
        yield
