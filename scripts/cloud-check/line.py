"""Order the checks that wait on this machine for one runner."""

from __future__ import annotations

import fcntl
import os
import re
import sys
import tempfile
import time
from pathlib import Path


CAPACITY_WAIT_SECONDS = 3600
CAPACITY_POLL_SECONDS = 1
CAPACITY_TIMEOUT = "workspace runner pool remained busy until the capacity wait expired"
MAX_BUSY_POLL_SECONDS = 4
STALLED_SECONDS = 600
CONNECT_ATTEMPTS = 5
FULL_SUITE = re.compile(
    r"\bnpm\s+(?:-\S+\s+(?:[^-\s]\S*\s+)?)*(?:(?:run|run-script)\s+)?(?:-\S+\s+)*(?:check|test|t)(?![\w:./-])"
    r"|\brun-tests\.mjs(?!(?:\s+--concurrency=\d+)*\s+--"
    r"(?:team-(?:operation-failure|check-stop|leftovers|search-host)|main-check-real|workspace-pool-gc)(?=$|[\s;&|<>()]))"
    r"|\btests/\*"
)
TEST_FILE = re.compile(r"\btests/\S+\.test\.\w+")
FOCUSED_TEST_FILES = 20


def slot_kind(mode: str, argv: list[str]) -> str:
    command = " ".join(argv)
    embedded = (arg for arg in argv if "run-tests.mjs" in arg and len(arg.split()) > 1)
    broad = FULL_SUITE.search(command) or any(FULL_SUITE.search(arg) for arg in embedded)
    broad = broad or len(TEST_FILE.findall(command)) > FOCUSED_TEST_FILES
    return "full" if mode != "npm" or broad else "focused"


def is_waiting(path: Path) -> bool:
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except FileNotFoundError:
        return False
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return time.time() - os.fstat(descriptor).st_mtime < STALLED_SECONDS
    else:
        path.unlink(missing_ok=True)
        return False
    finally:
        os.close(descriptor)


class Place:
    """One caller's place in a line.

    The kernel frees it when the caller ends. A caller that stops refreshing it
    is passed until it runs again.
    """

    def __init__(self, directory: Path) -> None:
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.directory = directory
        self.descriptor, unlisted = tempfile.mkstemp(prefix=".", dir=directory)
        fcntl.flock(self.descriptor, fcntl.LOCK_EX)
        self.path = directory / f"{time.time_ns():020d}-{os.getpid()}"
        os.rename(unlisted, self.path)

    def ahead(self) -> int:
        names = sorted(name for name in os.listdir(self.directory) if not name.startswith("."))
        return sum(is_waiting(self.directory / name) for name in names if name < self.path.name)

    def refresh(self) -> None:
        if self.descriptor >= 0:
            os.utime(self.descriptor)

    def leave(self) -> None:
        if self.descriptor >= 0:
            self.path.unlink(missing_ok=True)
            os.close(self.descriptor)
            self.descriptor = -1


def dispatch_in_order(candidates: list[tuple[str, list[str]]], places: dict[str, Place], digest: str,
                      attempt) -> tuple[str, int, dict]:
    """Dispatch once to the first guest that has a free slot, in arrival order.

    Another attempt is permitted only when no archive byte was sent: after the
    guest's exact BUSY line, or when SSH failed before the guest answered. Every
    other transport outcome is final because command start may be ambiguous.
    """
    if not candidates:
        raise RuntimeError("no eligible runner remains for this dispatch")

    def refresh() -> None:
        for alias, _ in candidates:
            places[alias].refresh()

    def leave() -> None:
        for place in places.values():
            place.leave()

    deadline = time.monotonic() + CAPACITY_WAIT_SECONDS
    next_probe: dict[str, float] = dict.fromkeys(places, 0.0)
    busy_delay: dict[str, float] = dict.fromkeys(places, CAPACITY_POLL_SECONDS)
    failures = dict.fromkeys(places, 0)
    announced = None
    try:
        while True:
            refresh()
            ahead = {alias: places[alias].ahead() for alias, _ in candidates}
            if all(ahead.values()) and ahead != announced:
                announced = ahead
                print("Waiting in line: " + ", ".join(f"{count} ahead for {alias}" for alias, count in ahead.items()),
                      file=sys.stderr, flush=True)
            for alias, transport in list(candidates):
                if ahead[alias]:
                    continue
                now = time.monotonic()
                if now >= deadline:
                    raise TimeoutError(CAPACITY_TIMEOUT)
                if now < next_probe[alias]:
                    continue
                print(f"Dispatch to {alias} (archive SHA-256 {digest})", file=sys.stderr, flush=True)
                receipt = {}
                try:
                    code = attempt(transport, receipt, leave)
                except ConnectionRefusedError:
                    if places[alias].descriptor < 0:
                        raise
                    failures[alias] += 1
                    print(f"Runner {alias} was not reached (attempt {failures[alias]} of {CONNECT_ATTEMPTS}); checkout not sent",
                          file=sys.stderr, flush=True)
                    if failures[alias] < CONNECT_ATTEMPTS:
                        busy_delay[alias] = CAPACITY_POLL_SECONDS
                        next_probe[alias] = time.monotonic() + 2 ** (failures[alias] - 1)
                    elif len(candidates) == 1:
                        return alias, 255, {}
                    else:
                        places[alias].leave()
                        candidates = [candidate for candidate in candidates if candidate[0] != alias]
                        del failures[alias], next_probe[alias], busy_delay[alias]
                    continue
                else:
                    if code is not None:
                        return alias, code, receipt
                    failures[alias] = 0
                    print(f"Runner {alias} is busy; checkout not sent", file=sys.stderr, flush=True)
                    next_probe[alias] = time.monotonic() + busy_delay[alias]
                    busy_delay[alias] = min(2 * busy_delay[alias], MAX_BUSY_POLL_SECONDS)
                finally:
                    refresh()
            now = time.monotonic()
            remaining = deadline - now
            if remaining <= 0:
                raise TimeoutError(CAPACITY_TIMEOUT)
            waits = [remaining]
            if any(ahead[alias] for alias, _ in candidates):
                waits.append(CAPACITY_POLL_SECONDS)
            waits.extend(max(0.0, next_probe[alias] - now) for alias, _ in candidates if not ahead[alias])
            delay = min(waits)
            if delay > 0:
                refresh()
                time.sleep(delay)
    finally:
        leave()
