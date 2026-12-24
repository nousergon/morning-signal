"""What a person should look at although the run finished.

``episode.main()`` exits with :data:`EXIT_PROBLEMS` when a finished run reported any. A run that
failed raises instead.
"""

from __future__ import annotations

import logging

log = logging.getLogger("morning-signal")

#: The run finished, but look at the log.
EXIT_PROBLEMS = 3

reported: list[str] = []


def report(message: str) -> None:
    log.error(message)
    reported.append(message)


def clear() -> None:
    reported.clear()
