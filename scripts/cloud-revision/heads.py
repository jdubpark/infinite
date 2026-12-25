"""Active head tracking, supersession checks, and priority scheduling."""

from __future__ import annotations

import fcntl
import json
import os
import re
import stat
import sys
import time
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from contextlib import ExitStack, contextmanager
from pathlib import Path
from typing import Callable, NamedTuple
from urllib.error import HTTPError, URLError


SHA = re.compile(r"[0-9a-f]{40,64}\Z", re.ASCII)
CLOSED_PULL_TTL = 7 * 24 * 60 * 60
MAX_CLOSED_PULLS = 512
CAPACITY_RETRY_SECONDS = 5
SUPERSEDED_DESCRIPTION = "Cloud verification superseded by newer revision"


class HeadsDeps(NamedTuple):
    error_cls: type[Exception]
    private_file: Callable[[Path], bytes]
    atomic_json: Callable[[Path, dict], None]
    config_digest: Callable[[dict], str]
    publish_current: Callable[[dict, str, str, str, str], None]


def valid_head_ref(value: object) -> bool:
    return (isinstance(value, str) and bool(value) and ".." not in value
            and not any(ord(ch) < 32 or ord(ch) == 127 for ch in value))


def pull_key(ref: str, head_ref: str) -> str:
    return f"{ref}\0{head_ref}"


def timestamp_ns(record: dict, sec_key: str, ns_key: str) -> int | None:
    sec, ns = record.get(sec_key), record.get(ns_key)
    return ns if type(sec) is int and type(ns) is int and ns // 1_000_000_000 == sec else None


def record_sort_ns(record: dict, sec_key: str, ns_key: str) -> int:
    ns = timestamp_ns(record, sec_key, ns_key)
    return ns if ns is not None else (record[sec_key] * 1_000_000_000 if type(record.get(sec_key)) is int else 0)


def parse_closed_entry(value: object) -> dict | None:
    if type(value) is int:
        return {"closedAt": value}
    if not isinstance(value, dict) or type(value.get("closedAt")) is not int:
        return None
    ns = timestamp_ns(value, "closedAt", "closedAtNs")
    return {"closedAt": value["closedAt"], **({"closedAtNs": ns} if ns is not None else {})}


@contextmanager
def private_lock(path: Path, mode: int, *, error_cls: type[Exception], heal_mode: bool = False):
    try:
        fd = os.open(path, os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0), 0o600)
    except OSError as error:
        raise error_cls(f"{path.name} cannot be opened safely") from error
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid():
            raise error_cls(f"{path.name} has unsafe ownership or type")
        if info.st_mode & 0o077:
            if not heal_mode:
                raise error_cls(f"{path.name} has unsafe permissions")
            os.fchmod(fd, 0o600)
        try:
            fcntl.flock(fd, mode)
        except BlockingIOError:
            if not mode & fcntl.LOCK_NB:
                raise
        else:
            yield True
            return
    finally:
        os.close(fd)
    yield False


def heads_lock(state: Path, mode: int = fcntl.LOCK_EX, *, error_cls: type[Exception] = RuntimeError):
    return private_lock(state / "heads.lock", mode, error_cls=error_cls)


def try_lease(path: Path, *, error_cls: type[Exception], heal_mode: bool = False):
    return private_lock(path, fcntl.LOCK_EX | fcntl.LOCK_NB, error_cls=error_cls, heal_mode=heal_mode)


def prune_closed_pulls(closed: dict[str, object], now: int) -> dict[str, dict]:
    cutoff = now - CLOSED_PULL_TTL
    fresh = []
    for key, raw in closed.items():
        if not isinstance(key, str):
            continue
        entry = parse_closed_entry(raw)
        if entry is not None and entry["closedAt"] >= cutoff:
            fresh.append((key, entry))
    if len(fresh) > MAX_CLOSED_PULLS:
        fresh = sorted(fresh, key=lambda item: (record_sort_ns(item[1], "closedAt", "closedAtNs"), item[0]), reverse=True)[:MAX_CLOSED_PULLS]
    return dict(fresh)


def parse_heads_payload(raw: object, config: dict, *, digest: str) -> dict | None:
    if not isinstance(raw, dict) or raw.get("configDigest") != digest:
        return None
    branches_raw, pulls_raw, closed_raw = raw.get("branches"), raw.get("pulls"), raw.get("closedPulls")
    obs_started, obs_at = raw.get("observedStartedAt"), raw.get("observedAt")
    if (not isinstance(branches_raw, dict) or not isinstance(pulls_raw, dict) or not isinstance(closed_raw, dict)
            or (obs_started is not None and type(obs_started) is not int) or (obs_at is not None and type(obs_at) is not int)):
        return None
    enrolled, branches, pulls, closed = set(config["refs"]), {}, {}, {}

    def parsed_entry(entry: object, extra: dict | None = None) -> dict | None:
        if not isinstance(entry, dict) or not isinstance(entry.get("sha"), str) or not SHA.fullmatch(entry["sha"]) or type(entry.get("updatedAt")) is not int:
            return None
        ns = timestamp_ns(entry, "updatedAt", "updatedAtNs")
        return {"sha": entry["sha"], "updatedAt": entry["updatedAt"], **(extra or {}), **({"updatedAtNs": ns} if ns is not None else {})}

    for ref, entry in branches_raw.items():
        if not isinstance(ref, str) or ref not in enrolled or (parsed := parsed_entry(entry)) is None:
            return None
        last_push = entry.get("lastPushAtNs")
        if type(last_push) is int and last_push >= record_sort_ns(parsed, "updatedAt", "updatedAtNs"):
            parsed["lastPushAtNs"] = last_push
        branches[ref] = parsed
    for key, entry in pulls_raw.items():
        ref, head_ref = (entry.get("ref"), entry.get("headRef")) if isinstance(entry, dict) else (None, None)
        if (not isinstance(key, str) or ref not in enrolled or not valid_head_ref(head_ref)
                or key != pull_key(ref, head_ref) or (parsed := parsed_entry(entry, {"ref": ref, "headRef": head_ref})) is None):
            return None
        pulls[key] = parsed
    for key, raw_closed in closed_raw.items():
        if not isinstance(key, str) or (parsed := parse_closed_entry(raw_closed)) is None:
            return None
        closed[key] = parsed
    obs_ns = timestamp_ns(raw, "observedStartedAt", "observedStartedAtNs")
    return {"configDigest": raw["configDigest"], "branches": branches, "pulls": pulls, "closedPulls": closed,
            "observedStartedAt": obs_started, "observedAt": obs_at, **({"observedStartedAtNs": obs_ns} if obs_ns is not None else {})}


def read_heads_file(config: dict, state: Path, *, strict: bool, create: bool = False, deps: HeadsDeps) -> dict | None:
    path = state / "heads.json"
    if path.is_symlink():
        raise deps.error_cls("heads state cannot be a symlink")
    digest = deps.config_digest(config)
    if not path.exists():
        return {"configDigest": digest, "branches": {}, "pulls": {}, "closedPulls": {}, "observedStartedAt": None, "observedAt": None} if create else None
    try:
        parsed = parse_heads_payload(json.loads(deps.private_file(path)), config, digest=digest)
    except (UnicodeError, json.JSONDecodeError) as error:
        if strict:
            raise deps.error_cls("heads state is invalid") from error
        return None
    if parsed is None and strict:
        raise deps.error_cls("heads state belongs to a different enrollment or is invalid")
    return parsed


def load_heads(config: dict, state: Path, *, deps: HeadsDeps) -> dict | None:
    with heads_lock(state, fcntl.LOCK_SH, error_cls=deps.error_cls):
        return read_heads_file(config, state, strict=False, deps=deps)


def active_head_shas(heads: dict) -> set[str]:
    return {entry["sha"] for entry in heads.get("branches", {}).values()} | {entry["sha"] for entry in heads.get("pulls", {}).values()}


def update_heads_for_event(config: dict, state: Path, accepted: dict, *, deps: HeadsDeps) -> dict:
    with heads_lock(state, fcntl.LOCK_EX, error_cls=deps.error_cls):
        heads = read_heads_file(config, state, strict=True, create=True, deps=deps)
        event, ref, sha, received_at, received_ns = accepted["event"], accepted["ref"], accepted["sha"], accepted["receivedAt"], accepted["receivedAtNs"]
        if event == "push":
            existing = heads["branches"].get(ref)
            if existing is None or existing.get("lastPushAtNs", record_sort_ns(existing, "updatedAt", "updatedAtNs")) <= received_ns:
                if existing is not None and existing["sha"] == sha:
                    existing["lastPushAtNs"] = received_ns
                else:
                    heads["branches"][ref] = {"sha": sha, "updatedAt": received_at, "updatedAtNs": received_ns}
        else:
            key = pull_key(ref, accepted["headRef"])
            existing = heads["pulls"].get(key)
            existing_closed = heads["closedPulls"].get(key)
            if event == "pull_request":
                if existing is None:
                    closed_ns = timestamp_ns(existing_closed, "closedAt", "closedAtNs") if existing_closed is not None else None
                    closed_newer = (
                        existing_closed is not None
                        and (closed_ns > received_ns if closed_ns is not None else existing_closed["closedAt"] > received_at)
                    )
                    if not closed_newer:
                        heads["closedPulls"].pop(key, None)
                        heads["pulls"][key] = {"sha": sha, "ref": ref, "headRef": accepted["headRef"], "updatedAt": received_at, "updatedAtNs": received_ns}
                else:
                    heads["closedPulls"].pop(key, None)
                    if record_sort_ns(existing, "updatedAt", "updatedAtNs") <= received_ns:
                        heads["pulls"][key] = {"sha": sha, "ref": ref, "headRef": accepted["headRef"], "updatedAt": received_at, "updatedAtNs": received_ns}
            elif existing is None or record_sort_ns(existing, "updatedAt", "updatedAtNs") <= received_ns:
                heads["pulls"].pop(key, None)
                if existing_closed is None or record_sort_ns(existing_closed, "closedAt", "closedAtNs") <= received_ns:
                    heads["closedPulls"][key] = {"closedAt": received_at, "closedAtNs": received_ns}
        heads["closedPulls"] = prune_closed_pulls(heads["closedPulls"], max(int(time.time()), received_at))
        deps.atomic_json(state / "heads.json", heads)
        return heads


def record_observed_heads(config: dict, state: Path, branches: dict[str, str], pulls: dict[str, dict[str, str]],
                          started_at: int, *, started_at_ns: int | None = None, deps: HeadsDeps) -> dict:
    enrolled = set(config["refs"])
    if (type(started_at) is not int or (started_at_ns is not None and type(started_at_ns) is not int)
            or not isinstance(branches, dict) or not isinstance(pulls, dict)
            or any(ref not in enrolled or not isinstance(sha, str) or not SHA.fullmatch(sha) for ref, sha in branches.items())
            or any(not isinstance(entry, dict) or entry.get("ref") not in enrolled or not valid_head_ref(entry.get("headRef"))
                   or key != pull_key(entry["ref"], entry["headRef"]) or not isinstance(entry.get("sha"), str) or not SHA.fullmatch(entry["sha"])
                   for key, entry in pulls.items())):
        raise deps.error_cls("observed heads payload is outside the enrollment")

    def newer_than_scan(entry: dict, sec_key: str, ns_key: str) -> bool:
        if "lastPushAtNs" in entry:
            return entry["lastPushAtNs"] >= (started_at_ns if started_at_ns is not None else started_at * 1_000_000_000)
        ns = timestamp_ns(entry, sec_key, ns_key) if started_at_ns is not None else None
        return ns >= started_at_ns if ns is not None else type(entry.get(sec_key)) is int and entry[sec_key] >= started_at

    with heads_lock(state, fcntl.LOCK_EX, error_cls=deps.error_cls):
        heads = read_heads_file(config, state, strict=True, create=True, deps=deps)
        now_ns = time.time_ns()
        now = now_ns // 1_000_000_000
        next_branches = {ref: (ex if ex and (ex["sha"] == sha or newer_than_scan(ex, "updatedAt", "updatedAtNs"))
                               else {"sha": sha, "updatedAt": now, "updatedAtNs": now_ns})
                         for ref, sha in branches.items() for ex in (heads["branches"].get(ref),)}
        next_branches.update({ref: ex for ref, ex in heads["branches"].items()
                              if ref in enrolled and ref not in next_branches and newer_than_scan(ex, "updatedAt", "updatedAtNs")})
        next_pulls, next_closed = {}, dict(heads["closedPulls"])
        for key, entry in pulls.items():
            ex = heads["pulls"].get(key)
            ex_closed = heads["closedPulls"].get(key)
            if ex is None and ex_closed is not None and newer_than_scan(ex_closed, "closedAt", "closedAtNs"):
                continue
            next_closed.pop(key, None)
            next_pulls[key] = (ex if ex and (ex["sha"] == entry["sha"] or newer_than_scan(ex, "updatedAt", "updatedAtNs"))
                               else {"sha": entry["sha"], "ref": entry["ref"], "headRef": entry["headRef"], "updatedAt": now, "updatedAtNs": now_ns})
        for key, ex in heads["pulls"].items():
            if key not in next_pulls:
                if ex["ref"] in enrolled and newer_than_scan(ex, "updatedAt", "updatedAtNs"):
                    next_pulls[key] = ex
                else:
                    next_closed[key] = {"closedAt": now, "closedAtNs": now_ns}
        heads.update(branches=next_branches, pulls=next_pulls, closedPulls=prune_closed_pulls(next_closed, now), observedAt=now)
        prev_ns = record_sort_ns(heads, "observedStartedAt", "observedStartedAtNs")
        if started_at_ns is not None and started_at_ns >= prev_ns:
            heads["observedStartedAt"], heads["observedStartedAtNs"] = started_at, started_at_ns
        elif started_at_ns is None and started_at * 1_000_000_000 >= prev_ns:
            heads["observedStartedAt"] = started_at
            heads.pop("observedStartedAtNs", None)
        deps.atomic_json(state / "heads.json", heads)
        return heads


def job_deliveries(job: dict) -> list[dict]:
    deliveries = job.get("deliveries")
    return [item for item in deliveries if isinstance(item, dict)] if isinstance(deliveries, list) and deliveries else [job]


def job_timestamps(job: dict) -> tuple[int, int, int | None, int | None]:
    items = job_deliveries(job)
    secs = [item["receivedAt"] for item in items if type(item.get("receivedAt")) is int]
    latest_sec = max(secs) if secs else (job["receivedAt"] if type(job.get("receivedAt")) is int else None)
    exact = [timestamp_ns(item, "receivedAt", "receivedAtNs") for item in items]
    exact_latest = max(exact) if exact and all(value is not None for value in exact) else None
    bounds = [record_sort_ns(item, "receivedAt", "receivedAtNs") for item in items] or [record_sort_ns(job, "receivedAt", "receivedAtNs")]
    return min(bounds), max(bounds), latest_sec, exact_latest


def delivery_superseded(delivery: dict, sha: str, branches: dict, pulls: dict, closed: dict) -> bool:
    event, ref = delivery.get("event"), delivery.get("ref")
    if event == "push":
        return isinstance(ref, str) and ref in branches and branches[ref]["sha"] != sha
    if event != "pull_request" or not isinstance(ref, str) or not valid_head_ref(delivery.get("headRef")):
        return False
    key = pull_key(ref, delivery["headRef"])
    if key in pulls:
        return pulls[key]["sha"] != sha
    closed_entry = parse_closed_entry(closed.get(key))
    if closed_entry is None:
        return False
    closed_ns = timestamp_ns(closed_entry, "closedAt", "closedAtNs")
    delivery_at = delivery.get("receivedAt")
    delivery_ns = timestamp_ns(delivery, "receivedAt", "receivedAtNs")
    if closed_ns is not None and delivery_ns is not None:
        return closed_ns >= delivery_ns
    return type(delivery_at) is int and closed_entry["closedAt"] >= delivery_at


class HeadIndex(NamedTuple):
    active_shas: set[str]
    branches_by_sha: dict[str, list[dict]]
    pulls_by_sha: dict[str, list[dict]]


def index_heads(heads: dict) -> HeadIndex:
    def by_sha(entries: dict) -> dict[str, list[dict]]:
        grouped = {}
        for entry in entries.values():
            grouped.setdefault(entry["sha"], []).append(entry)
        return grouped

    return HeadIndex(active_head_shas(heads), by_sha(heads.get("branches", {})), by_sha(heads.get("pulls", {})))


def sha_superseded(job: dict, heads: dict | None, digest: str, *, index: HeadIndex | None = None) -> bool:
    if not isinstance(heads, dict) or heads.get("configDigest") != digest:
        return False
    sha = job.get("sha")
    if not isinstance(sha, str) or not SHA.fullmatch(sha):
        return False
    if sha in (index.active_shas if index is not None else active_head_shas(heads)):
        return False
    _, _, latest_sec, exact_latest = job_timestamps(job)
    observed_started = heads.get("observedStartedAt")
    if type(observed_started) is int:
        observed_ns = timestamp_ns(heads, "observedStartedAt", "observedStartedAtNs")
        if (exact_latest < observed_ns if observed_ns is not None and exact_latest is not None
                else latest_sec is not None and latest_sec < observed_started):
            return True
    deliveries = job_deliveries(job)
    branches, pulls, closed = heads.get("branches") or {}, heads.get("pulls") or {}, heads.get("closedPulls") or {}
    return bool(deliveries) and all(delivery_superseded(item, sha, branches, pulls, closed) for item in deliveries)


def is_superseded(job: dict, heads: dict | None, digest: str, *, index: HeadIndex | None = None) -> bool:
    return job.get("result") not in {"success", "failure", "error"} and sha_superseded(job, heads, digest, index=index)


def job_priority(job_path: Path, job: dict, heads: dict | None, digest: str, *,
                 index: HeadIndex | None = None) -> tuple[int, int, str]:
    first_ns, latest_ns, latest_sec, exact_latest = job_timestamps(job)
    sha = job.get("sha")
    if not isinstance(heads, dict) or heads.get("configDigest") != digest or not isinstance(sha, str):
        return (3, first_ns, job_path.name)
    if index is None:
        index = index_heads(heads)
    branches = heads.get("branches") or {}
    matching_pulls = index.pulls_by_sha.get(sha, ())

    def up_to_date(branch_entry: dict | None) -> bool:
        if not isinstance(branch_entry, dict):
            return True
        branch_ns = timestamp_ns(branch_entry, "updatedAt", "updatedAtNs")
        if branch_ns is not None and exact_latest is not None:
            return exact_latest >= branch_ns
        return (latest_sec or 0) >= (branch_entry["updatedAt"] if type(branch_entry.get("updatedAt")) is int else 0)

    if matching_pulls and any(up_to_date(branches.get(entry.get("ref"))) for entry in matching_pulls):
        return (0, first_ns, job_path.name)
    if sha in index.branches_by_sha:
        return (1, -latest_ns, job_path.name)
    return (2, -latest_ns, job_path.name) if matching_pulls else (3, first_ns, job_path.name)


def apply_superseded(config: dict, job_path: Path, job: dict, api: str, *, deps: HeadsDeps) -> None:
    if not job.get("superseded") or type(job.get("supersededAt")) is not int:
        job["superseded"] = True
        job["supersededAt"] = job["supersededAt"] if type(job.get("supersededAt")) is int else int(time.time())
        deps.atomic_json(job_path, job)
    if job.get("pendingPublished") and not job.get("supersededPublished"):
        try:
            deps.publish_current(config, job["sha"], "error", SUPERSEDED_DESCRIPTION, api)
            job["supersededPublished"] = True
            deps.atomic_json(job_path, job)
        except (OSError, URLError, HTTPError, deps.error_cls):
            pass


class AttemptKey(NamedTuple):
    path: Path
    received_ns: int | None
    received_at: int | None
    preemptions: int | None


def attempt_key(job_path: Path, job: dict) -> AttemptKey:
    sec = job.get("receivedAt") if type(job.get("receivedAt")) is int else None
    ns = job.get("receivedAtNs") if type(job.get("receivedAtNs")) is int else None
    pre = job.get("preemptions") if type(job.get("preemptions")) is int else None
    return AttemptKey(job_path, ns, sec, pre)


def run_pending(config: dict, state: Path, api: str, *,
                run_job: Callable[[dict, Path, Path, str, str | None, ExitStack], bool | None],
                is_capacity_wait_recoverable: Callable[[Path, dict, dict], bool], deps: HeadsDeps) -> int:
    failures, active = 0, {}
    attempted, status_attempts = set(), set()
    settled: dict[str, tuple[int, int, int]] = {}
    retry_at: dict[tuple[Path, str], float] = {}
    exhausted: dict[AttemptKey, set[str]] = {}
    digest = deps.config_digest(config)
    runners = config["runners"]

    def record_failure(error: Exception) -> None:
        nonlocal failures
        failures += 1
        print(f"cloud-revision: job failed: {type(error).__name__}: {error}", file=sys.stderr)

    def unsettled_jobs():
        with os.scandir(state / "jobs") as entries:
            for entry in entries:
                if not entry.name.endswith(".json"):
                    continue
                try:
                    st = entry.stat()
                except OSError:
                    continue
                sig = (st.st_ino, st.st_mtime_ns, st.st_size)
                if settled.get(entry.name) != sig:
                    yield Path(entry.path), sig

    def scan():
        heads = load_heads(config, state, deps=deps)
        index = index_heads(heads) if heads is not None and heads.get("configDigest") == digest else None
        runnable, statuses = [], []
        for job_path, sig in unsettled_jobs():
            try:
                job = json.loads(job_path.read_text(encoding="utf-8"))
                if not isinstance(job, dict) or job.get("configDigest") != digest:
                    raise deps.error_cls("queued event belongs to a different enrollment")
                key = attempt_key(job_path, job)
                result = job.get("result")
                if result in {"success", "failure", "error"}:
                    if job.get("publishedResult") != result:
                        if key not in attempted and key not in status_attempts:
                            statuses.append(key)
                        continue
                    if result == "error" and sha_superseded(job, heads, digest, index=index):
                        continue
                    if result != "error" or not is_capacity_wait_recoverable(job_path, job, config):
                        settled[job_path.name] = sig
                        continue
                elif job.get("superseded") is True:
                    if job.get("pendingPublished") and not job.get("supersededPublished"):
                        if key not in status_attempts:
                            statuses.append(key)
                    else:
                        settled[job_path.name] = sig
                    continue
                elif is_superseded(job, heads, digest, index=index):
                    if key not in status_attempts:
                        statuses.append(key)
                    continue
                if key not in attempted:
                    runnable.append((job_priority(job_path, job, heads, digest, index=index), key))
            except Exception as error:
                settled[job_path.name] = sig
                record_failure(error)
        return sorted(runnable), sorted(statuses, key=lambda key: key.path.name)

    def dispatch(key: AttemptKey, *, verify: bool, excluded: set[str] | None = None) -> bool:
        nonlocal next_retry
        job_path = key.path
        try:
            with ExitStack() as locks:
                if not locks.enter_context(try_lease(job_path.with_suffix(".worker.lock"), error_cls=deps.error_cls, heal_mode=True)):
                    return False
                runner = None
                if verify:
                    now = time.monotonic()
                    offers = {name: retry_at.get((job_path, name), 0.0) for name in runners
                              if excluded is None or name not in excluded}
                    for name in sorted(offers, key=offers.__getitem__):
                        if offers[name] > now:
                            if next_retry is None or offers[name] < next_retry:
                                next_retry = offers[name]
                            break
                        path = state / "runners" / f"{name}.lock"
                        if locks.enter_context(try_lease(path, error_cls=deps.error_cls)):
                            runner = name
                            break
                    if runner is None:
                        return False
                leases = locks.pop_all()
                try:
                    future = pool.submit(run_job, config, state, job_path, api, runner, leases)
                except BaseException:
                    leases.close()
                    raise
                if verify:
                    attempted.add(key)
                else:
                    status_attempts.add(key)
                active[future] = (key, runner)
                return True
        except Exception as error:
            attempted.add(key)
            record_failure(error)
            return False

    with ThreadPoolExecutor(max_workers=len(runners) + 1) as pool:
        while True:
            runnable, statuses = scan()
            next_retry: float | None = None
            verifying = sum(runner is not None for _, runner in active.values())
            for _, key in runnable:
                if verifying == len(runners):
                    break
                excluded = {runner for _, runner in active.values() if runner is not None}
                has_fresh_active = any(
                    runner is not None and not future.done() and runner not in exhausted.get(active_key, ())
                    for future, (active_key, runner) in active.items()
                )
                if not has_fresh_active:
                    excluded.update(exhausted.get(key, ()))
                if dispatch(key, verify=True, excluded=excluded):
                    verifying += 1
            if len(active) == verifying:
                for key in statuses:
                    if key not in status_attempts and dispatch(key, verify=False):
                        break
            if not active:
                return failures
            timeout = min(1.0, max(0.0, next_retry - time.monotonic())) if next_retry is not None else 1.0
            done, _ = wait(active, timeout=timeout, return_when=FIRST_COMPLETED)
            for future in done:
                key, runner = active.pop(future)
                try:
                    capacity_wait = future.result()
                    if capacity_wait is None:
                        attempted.discard(key)
                    elif capacity_wait and runner is not None:
                        exhausted.setdefault(key, set()).add(runner)
                        retry_at[key.path, runner] = time.monotonic() + CAPACITY_RETRY_SECONDS
                        attempted.discard(key)
                except Exception as error:
                    attempted.add(key)
                    record_failure(error)
