"""Sign and deliver published base branch check results."""

from __future__ import annotations

import hashlib
import hmac
import ipaddress
import json
import os
import re
import sys
import time
import uuid
from http.client import HTTPException
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener


MAX_AGE = 24 * 60 * 60
PERMANENT = {400, 401, 403, 404, 410, 413}
OUTCOMES = ("recorded", "duplicate", "suppressed", "ignored", "cleared")


def valid_url(url: str) -> bool:
    try:
        parts = urlsplit(url)
        if (not parts.hostname or parts.username is not None or parts.port == 0
                or re.search(r"[\s\x00-\x1f\x7f\\]", url) or parts.fragment):
            return False
        return parts.scheme == "https" or (parts.scheme == "http" and ipaddress.ip_address(parts.hostname).is_loopback)
    except ValueError:
        return False


def validate(settings: dict, refs: list[str], private_file, error_cls) -> None:
    fields = {"url", "producer", "projectId", "workflow", "secretFile"}
    if (not isinstance(settings, dict) or set(settings) - {"ref"} != fields
            or any(not isinstance(value, str) or not value for value in settings.values())):
        raise error_cls("ciSignal must contain the documented enrollment fields")
    if "ref" not in settings:
        if len(refs) != 1:
            raise error_cls("ciSignal.ref is required for multiple enrolled refs")
        settings["ref"] = refs[0]
    if settings["ref"] not in refs or not re.fullmatch(r"refs/heads/[^\s\x00-\x1f\x7f]+", settings["ref"]):
        raise error_cls("ciSignal.ref must be an enrolled branch ref")
    if not valid_url(settings["url"]):
        raise error_cls("ciSignal.url requires HTTPS or a loopback HTTP address")
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", settings["producer"]):
        raise error_cls("invalid ciSignal.producer")
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,127}", settings["projectId"]):
        raise error_cls("invalid ciSignal.projectId")
    workflow = settings["workflow"]
    if not re.fullmatch(r"[^\x00-\x1f\x7f-\x9f]{1,200}", workflow) or workflow.strip() != workflow:
        raise error_cls("invalid ciSignal.workflow")
    read_secret(settings, private_file, error_cls)


def read_secret(settings: dict, private_file, error_cls) -> bytes:
    path = Path(settings["secretFile"])
    if not path.is_absolute():
        raise error_cls("ciSignal.secretFile must be an absolute path")
    secret = private_file(path, strip=False)
    if not secret:
        raise error_cls("ciSignal.secretFile must name a nonempty private file at an absolute path")
    return secret


def target(settings: dict) -> dict:
    return {key: settings[key] for key in ("ref", "producer", "projectId", "workflow")}


def base_push(config: dict, delivery: dict) -> bool:
    return delivery.get("event") == "push" and delivery.get("ref") == config["ciSignal"]["ref"]


def verified_result(job: dict) -> bool:
    code = job.get("checkExit")
    digest = job.get("receiptSha256")
    if type(code) is not int or code < 0 or not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest):
        return False
    if "reusedFrom" in job:
        return code == 0 and job.get("result") == "success"
    return (type(job.get("launcherExit")) is int and job["launcherExit"] == code
            and job.get("result") == ("success" if code == 0 else "failure"))


def reportable(job: dict) -> bool:
    return job.get("publishedResult") == job.get("result") and verified_result(job)


def enqueue(config: dict, job: dict, deliveries: list[dict], heads: dict | None, attempt: int) -> None:
    if not reportable(job) or job.get("superseded") or not 1 <= attempt <= 1000 or len(job["sha"]) not in (40, 64):
        return
    if not any(base_push(config, delivery) for delivery in deliveries):
        return
    ref = config["ciSignal"]["ref"]
    if heads is not None and heads["branches"].get(ref, {}).get("sha") != job["sha"]:
        return
    job["ciSignalTarget"] = target(config["ciSignal"])
    job["ciSignal"] = {"state": "pending", "conclusion": job["publishedResult"], "attempt": attempt, "tries": 0}


def signed_request(config: dict, job: dict, secret: bytes) -> Request:
    settings, report = config["ciSignal"], job["ciSignal"]
    payload = {
        "v": 1, "reportId": report["reportId"], "projectId": settings["projectId"],
        "repository": config["repository"], "ref": job["ciSignalTarget"]["ref"], "headSha": job["sha"],
        "workflow": settings["workflow"], "checkName": config["context"], "executionAttempt": report["attempt"],
        "conclusion": report["conclusion"], "completedAt": job["completedAt"], "enrollmentSha256": job["configDigest"],
    }
    if report["conclusion"] == "failure":
        payload["failureClass"] = "check-failed"
    raw = json.dumps(payload, separators=(",", ":")).encode()
    timestamp = str(int(time.time()))
    producer = settings["producer"]
    message = f"infinite-ci-v1\n{producer}\n{timestamp}\n{hashlib.sha256(raw).hexdigest()}"
    return Request(settings["url"], data=raw, method="POST", headers={
        "Content-Type": "application/json",
        "X-Infinite-CI-Producer": producer,
        "X-Infinite-CI-Timestamp": timestamp,
        "X-Infinite-CI-Signature": "v1=" + hmac.new(secret, message.encode(), hashlib.sha256).hexdigest(),
    })


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def post(request: Request) -> tuple[int, dict]:
    proxy = ProxyHandler({}) if request.type == "http" else ProxyHandler()
    try:
        response = build_opener(proxy, NoRedirect()).open(request, timeout=10)
    except HTTPError as error:
        response = error
    with response:
        if response.code in PERMANENT:
            return response.code, {}
        try:
            body = json.loads(response.read(8192))
        except (ValueError, RecursionError):
            body = {}
        return response.code, body if isinstance(body, dict) else {}


def drop(report: dict, reason: str) -> None:
    report.update(state="dropped", reason=reason)
    report.pop("nextTryAt", None)
    print(f"cloud-revision: dropped CI report {report.get('reportId', 'before first try')} ({reason})", file=sys.stderr)


def drop_reason(config: dict, job: dict, heads: dict | None, now: int) -> str | None:
    report = job["ciSignal"]
    ref = config["ciSignal"]["ref"]
    if now - report.get("firstTryAt", now) >= MAX_AGE:
        return "expired"
    if job.get("ciSignalTarget") != target(config["ciSignal"]):
        return "target-changed"
    if not reportable(job) or report.get("conclusion") != job["publishedResult"]:
        return "unverified"
    if job.get("superseded") or (heads is not None and heads["branches"].get(ref, {}).get("sha") != job["sha"]):
        return "superseded"
    return None


def begin(config: dict, job: dict, heads: dict | None, now: int) -> bool:
    report = job["ciSignal"]
    reason = drop_reason(config, job, heads, now)
    if reason:
        drop(report, reason)
    elif heads is not None and now >= report.get("nextTryAt", 0):
        if report["tries"] == 0:
            report.update(firstTryAt=now, reportId=str(uuid.uuid4()))
        report["tries"] += 1
        report["nextTryAt"] = now + backoff(report)
        return True
    return False


def backoff(report: dict) -> int:
    return min(30 * 2 ** min(report["tries"] - 1, 6), 1800)


def finish(report: dict, status: int | None, body: dict, now: int) -> None:
    if status == 200 and body.get("outcome") in OUTCOMES:
        report.update(state="delivered", outcome=body["outcome"])
        report.pop("nextTryAt", None)
    elif status in PERMANENT:
        report["status"] = status
        drop(report, f"HTTP {status}")
    elif now - report["firstTryAt"] >= MAX_AGE:
        drop(report, "expired")
    else:
        hint = body.get("retryAfterSeconds")
        report["nextTryAt"] = now + max(backoff(report), hint if type(hint) is int else 0)


def pending_jobs(state: Path, digest: str, settled: dict):
    with os.scandir(state / "jobs") as entries:
        for entry in entries:
            if not entry.name.endswith(".json"):
                continue
            try:
                info = entry.stat()
                signature = (info.st_ino, info.st_mtime_ns, info.st_size)
                if settled.get(entry.name) == signature:
                    continue
                path = Path(entry.path)
                snapshot = json.loads(path.read_bytes())
            except (OSError, ValueError):
                continue
            if (isinstance(snapshot, dict) and snapshot.get("configDigest") == digest
                    and snapshot.get("ciSignal", {}).get("state") == "pending"):
                yield path, snapshot
            else:
                settled[entry.name] = signature


def deliver_pending(config: dict, state: Path, heads, deps, queue_lock, send_report, *, settled: dict | None = None) -> None:
    def read_heads():
        try:
            return heads.load_heads(config, state, deps=deps)
        except (OSError, deps.error_cls):
            return None

    digest = deps.config_digest(config)
    for path, snapshot in pending_jobs(state, digest, settled if settled is not None else {}):
        now = int(time.time())
        if now < snapshot["ciSignal"].get("nextTryAt", 0) and not drop_reason(config, snapshot, read_heads(), now):
            continue
        lock = path.with_suffix(".queue.lock")
        with heads.try_lease(path.with_suffix(".worker.lock"), error_cls=deps.error_cls, heal_mode=True) as acquired:
            if not acquired:
                continue
            with queue_lock(lock):
                job = json.loads(deps.private_file(path))
                report = job.get("ciSignal", {})
                if job.get("configDigest") != digest or report.get("state") != "pending":
                    continue
                if not begin(config, job, read_heads(), int(time.time())):
                    if report["state"] == "dropped":
                        deps.atomic_json(path, job)
                    continue
                deps.atomic_json(path, job)
            try:
                secret = read_secret(config["ciSignal"], deps.private_file, deps.error_cls)
                status, body = send_report(signed_request(config, job, secret))
            except (OSError, HTTPException, ValueError, deps.error_cls):
                status, body = None, {}
            with queue_lock(lock):
                latest = json.loads(deps.private_file(path))
                if latest.get("ciSignal") == report:
                    finish(latest["ciSignal"], status, body, int(time.time()))
                    deps.atomic_json(path, latest)
