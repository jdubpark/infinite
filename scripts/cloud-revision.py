#!/usr/bin/env python3
"""Receive trusted GitHub events and verify enrolled revisions on cloud guests."""

from __future__ import annotations

import argparse
import fcntl
import hashlib
import hmac
import importlib.util
import json
import os
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
from contextlib import ExitStack
from functools import partial
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Callable
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


SHA = re.compile(r"[0-9a-f]{40,64}\Z", re.ASCII)
NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\Z", re.ASCII)
CONTEXT = re.compile(r"[A-Za-z0-9][A-Za-z0-9_./-]{0,99}\Z", re.ASCII)
MAX_BODY = 1_000_000
MAX_ATTEMPTS = 2
MAX_CAPACITY_OUTPUT = 1024 * 1024
PREEMPT_POLL_SECONDS = 0.5
LAUNCHER_TIMEOUT_SECONDS = 2 * 60 * 60
REUSE_MAX_AGE_SECONDS = 7 * 24 * 60 * 60


class RevisionError(RuntimeError):
    pass


class UnconfirmedExecution(RevisionError):
    pass


def private_file(path: Path, *, strip: bool = True) -> bytes:
    info = path.lstat()
    if path.is_symlink() or not path.is_file() or info.st_mode & 0o077:
        raise RevisionError(f"private file has unsafe permissions: {path.name}")
    data = path.read_bytes()
    return data.strip() if strip else data


def launcher_digest(launcher: Path) -> str:
    inputs = [launcher, launcher.parent.parent / ".nvmrc", launcher.parent.parent / "package.json"]
    runtime = launcher.parent / "cloud-check"
    inputs.extend(runtime / name for name in ("bootstrap.py", "worker.py", "project.py", "workspace_policy.py",
                                               "npm-shell.sh", "linux-runner.json"))
    if (runtime / "line.py").is_file():
        inputs.append(runtime / "line.py")
    hashes = [hashlib.sha256(path.read_bytes()).hexdigest() if path.is_file() else None for path in inputs]
    return canonical_digest(hashes)


def load_config(path: Path) -> dict:
    raw = json.loads(private_file(path))
    required = {"repository", "origin", "workspace", "snapshotRoot", "runner", "refs", "mode", "command", "profileSha256", "context", "stateDirectory", "launcher", "webhookSecretFile", "githubTokenFile"}
    if not isinstance(raw, dict) or set(raw) - {"runners", "ciSignal"} != required:
        raise RevisionError("config must contain the documented enrollment fields")
    if not isinstance(raw["repository"], str) or not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", raw["repository"]):
        raise RevisionError("invalid enrolled repository")
    if not isinstance(raw["origin"], str) or not raw["origin"] or "\n" in raw["origin"]:
        raise RevisionError("invalid enrolled Git origin")
    for field in ("workspace", "runner"):
        if not isinstance(raw[field], str) or not NAME.fullmatch(raw[field]):
            raise RevisionError(f"invalid {field} enrollment")
    runners = raw.get("runners", [raw["runner"]])
    if (not isinstance(runners, list) or not runners or runners[0] != raw["runner"]
            or any(not isinstance(name, str) or not NAME.fullmatch(name) for name in runners)
            or len(set(runners)) != len(runners)):
        raise RevisionError("runners must be a non-empty list of unique runner names starting with runner")
    raw["runners"] = list(runners)
    if not isinstance(raw["refs"], list) or not raw["refs"] or any(not isinstance(x, str) or not x.startswith("refs/heads/") or ".." in x or "\n" in x for x in raw["refs"]):
        raise RevisionError("refs must be a non-empty list of branch refs")
    if len(set(raw["refs"])) != len(raw["refs"]):
        raise RevisionError("duplicate enrolled refs")
    if "ciSignal" in raw:
        CI_SIGNAL.validate(raw["ciSignal"], raw["refs"], private_file, RevisionError)
    if raw["mode"] not in {"npm", "compose", "command"}:
        raise RevisionError("mode must be npm, compose or command")
    if not isinstance(raw["command"], list) or any(not isinstance(x, str) or not x or "\x00" in x for x in raw["command"]):
        raise RevisionError("command must be an argv array")
    if (raw["mode"] == "npm" and raw["command"] != ["npm", "run", "check"]
            or raw["mode"] == "compose" and raw["command"]
            or raw["mode"] == "command" and not raw["command"]):
        raise RevisionError("command does not match the enrolled verification mode")
    if not re.fullmatch(r"[0-9a-f]{64}", raw["profileSha256"]):
        raise RevisionError("invalid pinned runner profile digest")
    if not isinstance(raw["context"], str) or not CONTEXT.fullmatch(raw["context"]):
        raise RevisionError("invalid GitHub status context")
    for field in ("snapshotRoot", "stateDirectory", "launcher", "webhookSecretFile", "githubTokenFile"):
        if not isinstance(raw[field], str) or not Path(raw[field]).is_absolute():
            raise RevisionError(f"{field} must be an absolute path")
    root = Path(raw["snapshotRoot"]).resolve(strict=True)
    if not root.is_dir() or str(root) != raw["snapshotRoot"]:
        raise RevisionError("snapshotRoot must be a canonical directory")
    launcher = Path(raw["launcher"]).resolve(strict=True)
    if not launcher.is_file() or not os.access(launcher, os.X_OK):
        raise RevisionError("launcher must name the installed executable")
    raw["launcherSha256"] = launcher_digest(launcher)
    installed_profile = launcher.parent / "cloud-check/linux-runner.json"
    try:
        profile_value = json.loads(installed_profile.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError) as error:
        raise RevisionError("installed runner profile is missing or invalid") from error
    if canonical_digest(profile_value) != raw["profileSha256"]:
        raise RevisionError("installed runner profile does not match trusted enrollment")
    raw["snapshotRoot"] = str(root)
    raw["launcher"] = str(launcher)
    return raw


def state_dir(config: dict) -> Path:
    path = Path(config["stateDirectory"])
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    if path.is_symlink() or str(path.resolve()) != str(path) or path.stat().st_mode & 0o077:
        raise RevisionError("state directory must be private and not a symlink")
    for name in ("jobs", "runners"):
        directory = path / name
        directory.mkdir(mode=0o700, exist_ok=True)
        if directory.is_symlink() or directory.stat().st_mode & 0o077:
            raise RevisionError(f"{name} directory must be private and not a symlink")
    return path


def pin_enrollment(config: dict, state: Path) -> None:
    pin = state / "enrollment.json"
    digest = config_digest(config)
    if pin.exists():
        if pin.is_symlink() or json.loads(private_file(pin)).get("digest") != digest:
            raise RevisionError("enrollment changed; use a new state directory and status context")
    else:
        atomic_json(pin, {"digest": digest})
    registry = Path(config["stateDirectory"]).parent / ".contexts"
    registry.mkdir(mode=0o700, exist_ok=True)
    if registry.is_symlink() or registry.stat().st_mode & 0o077:
        raise RevisionError("context registry must be private and not a symlink")
    context_key = hashlib.sha256((config["repository"] + "\0" + config["context"]).encode()).hexdigest()
    context_pin = registry / f"{context_key}.json"
    if context_pin.exists():
        if context_pin.is_symlink() or json.loads(private_file(context_pin)).get("digest") != digest:
            raise RevisionError("status context is already bound to a different enrollment")
    else:
        atomic_json(context_pin, {"digest": digest})


def config_digest(config: dict) -> str:
    identity = {key: config[key] for key in ("repository", "origin", "workspace", "runner", "refs", "mode", "command", "profileSha256", "launcherSha256", "context")}
    if len(config["runners"]) > 1:
        identity["runners"] = config["runners"]
    return canonical_digest(identity)


def canonical_digest(value: object) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode("ascii")).hexdigest()


def effective_state_home() -> Path:
    if os.environ.get("XDG_STATE_HOME"):
        return Path(os.environ["XDG_STATE_HOME"])
    if os.environ.get("XDG_CONFIG_HOME"):
        return Path(os.environ["XDG_CONFIG_HOME"]).parent / ".local/state"
    return Path.home() / ".local/state"


def check_argv(config: dict) -> tuple[list[str], str]:
    return config["command"], config["mode"]


def receipt_path(config: dict, raw: str) -> Path:
    state_home = effective_state_home().resolve(strict=True)
    directory = state_home / config["workspace"] / "cloud-check/receipts"
    candidate = Path(raw)
    try:
        directory = directory.resolve(strict=True)
        path = candidate.resolve(strict=True)
    except OSError as error:
        raise RevisionError("cloud launcher receipt is missing") from error
    if not candidate.is_absolute() or candidate.is_symlink() or str(candidate) != str(path) or path.parent != directory:
        raise RevisionError("cloud launcher receipt is outside the enrolled workspace")
    info = path.stat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise RevisionError("cloud launcher receipt has unsafe ownership or permissions")
    directory_info = directory.stat()
    if directory_info.st_uid != os.geteuid() or directory_info.st_mode & 0o077:
        raise RevisionError("cloud launcher receipt directory is not private")
    return path


def execution_confirmed(guest: dict, mode: str) -> bool:
    if guest.get("mode") != mode or type(guest.get("exit")) is not int:
        return False
    if mode == "command":
        return True
    if mode == "npm":
        if not all(isinstance(guest.get(key), str) and guest[key].strip() for key in ("node", "npm")):
            return False
        hashes = ("lock",)
    elif mode == "compose":
        if guest.get("executed") is not True:
            return False
        hashes = ("recipe", "compose", "images", "stdout")
    else:
        return False
    return all(isinstance(guest.get(key), str) and re.fullmatch(r"[0-9a-f]{64}", guest[key]) for key in hashes)


def execution_error(mode: str) -> str:
    return f"Cloud receipt does not confirm {mode} check execution"


def verify_receipt(config: dict, sha: str, exit_code: int, output: bytes, argv: list[str], mode: str,
                   prior_receipts: set[str], *, runner: str) -> dict:
    lines = output.decode("utf-8", "replace").splitlines()
    receipt_lines = [line.removeprefix("RECEIPT ") for line in lines if line.startswith("RECEIPT ")]
    if not receipt_lines:
        raise RevisionError("cloud launcher returned no receipt")
    path = receipt_path(config, receipt_lines[-1])
    if path.name in prior_receipts:
        raise RevisionError("cloud launcher returned a stale receipt")
    record = json.loads(path.read_text(encoding="utf-8"))
    expected_project = hashlib.sha256(config["origin"].encode()).hexdigest()
    expected_command = hashlib.sha256(json.dumps(argv, separators=(",", ":"), ensure_ascii=True).encode("ascii")).hexdigest()
    if (record.get("version") != 1 or record.get("current") is not True or record.get("base") != sha
            or record.get("project") != expected_project or record.get("workspace") != config["workspace"]
            or record.get("worktreeChanges") != 0 or type(record.get("exit")) is not int or record["exit"] != exit_code):
        raise RevisionError("cloud launcher receipt does not match the enrolled source and check")
    runs = record.get("runs")
    if (not isinstance(runs, list) or len(runs) != 1 or not isinstance(runs[0], dict)
            or runs[0].get("runner") != runner):
        raise RevisionError("cloud launcher receipt does not identify the enrolled guest")
    guest = runs[0].get("receipt")
    if not isinstance(guest, dict) or not execution_confirmed(guest, mode):
        raise UnconfirmedExecution(execution_error(mode))
    if (guest.get("base") != sha or guest["exit"] != exit_code
            or guest.get("envelope") != record.get("envelope") or not guest.get("snapshot")
            or guest.get("commandSha256") != expected_command
            or canonical_digest(guest.get("profile")) != config["profileSha256"]
            or not guest.get("machine") or not guest.get("engine")):
        raise RevisionError("cloud guest receipt does not match the captured source")
    return record


def atomic_json(path: Path, value: dict) -> None:
    data = (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode()
    fd, tmp = tempfile.mkstemp(prefix=".pending-", dir=path.parent)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, path)
        directory = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def load_helper(name: str):
    path = Path(__file__).resolve().parent / "cloud-revision" / f"{name}.py"
    spec = importlib.util.spec_from_file_location(f"infinite_cloud_revision_{name}", path)
    if spec is None or spec.loader is None:
        raise RevisionError(f"trusted {name} module is unavailable")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


HEADS = load_helper("heads")
CI_SIGNAL = load_helper("ci_signal")
valid_head_ref = HEADS.valid_head_ref
pull_key = HEADS.pull_key
active_head_shas = HEADS.active_head_shas


def event_from(payload: dict, event: str, config: dict) -> dict | None:
    repository = payload.get("repository")
    if not isinstance(repository, dict) or repository.get("full_name") != config["repository"]:
        raise RevisionError("event repository is not enrolled")
    ref, sha, head_ref, out_event = None, None, None, event
    if event == "push":
        ref, sha = payload.get("ref"), payload.get("after")
        if sha == "0" * len(str(sha)):
            return None
    elif event == "pull_request":
        action = payload.get("action")
        if action not in {"opened", "reopened", "synchronize", "ready_for_review", "closed"}:
            return None
        pr = payload.get("pull_request")
        base, head = (pr.get("base") or {}, pr.get("head") or {}) if isinstance(pr, dict) else (None, None)
        if not isinstance(base, dict) or not isinstance(head, dict):
            raise RevisionError("malformed pull request event")
        base_repo, head_repo = base.get("repo") or {}, head.get("repo") or {}
        if base_repo.get("full_name") != config["repository"] or head_repo.get("full_name") != config["repository"] or head_repo.get("fork") is True:
            raise RevisionError("fork and foreign-repository heads are not trusted")
        ref = f"refs/heads/{base.get('ref')}" if isinstance(base.get("ref"), str) else None
        head_ref, sha = head.get("ref"), head.get("sha")
        if not valid_head_ref(head_ref):
            raise RevisionError("invalid pull request head ref")
        if action == "closed":
            out_event = "pull_request_closed"
    else:
        return None
    if ref not in config["refs"] or not isinstance(sha, str) or not SHA.fullmatch(sha):
        raise RevisionError("event ref or revision is outside the enrollment")
    now_ns = time.time_ns()
    return {"event": out_event, "ref": ref, "sha": sha, "receivedAt": now_ns // 1_000_000_000, "receivedAtNs": now_ns,
            **({"headRef": head_ref} if head_ref is not None else {})}


def publish(config: dict, token: bytes, sha: str, state: str, description: str, api: str) -> None:
    body = json.dumps({"state": state, "context": config["context"], "description": description[:140]}).encode()
    request = Request(f"{api.rstrip('/')}/repos/{config['repository']}/statuses/{sha}", data=body, method="POST", headers={"Authorization": "Bearer " + token.decode("ascii"), "Accept": "application/vnd.github+json", "Content-Type": "application/json", "X-GitHub-Api-Version": "2022-11-28"})
    with urlopen(request, timeout=20) as response:
        if response.status not in (200, 201):
            raise RevisionError(f"status API returned HTTP {response.status}")


def publish_current(config: dict, sha: str, state: str, description: str, api: str) -> None:
    publish(config, private_file(Path(config["githubTokenFile"])), sha, state, description, api)


HEADS_DEPS = HEADS.HeadsDeps(RevisionError, private_file, atomic_json, config_digest, publish_current)
queue_lock = partial(HEADS.private_lock, mode=fcntl.LOCK_EX, error_cls=RevisionError, heal_mode=True)
load_heads = partial(HEADS.load_heads, deps=HEADS_DEPS)
update_heads_for_event = partial(HEADS.update_heads_for_event, deps=HEADS_DEPS)
record_observed_heads = partial(HEADS.record_observed_heads, deps=HEADS_DEPS)
apply_superseded = partial(HEADS.apply_superseded, deps=HEADS_DEPS)


def git(root: Path, *args: str, env: dict | None = None) -> str:
    clean = {"PATH": "/usr/bin:/bin:/usr/local/bin", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_TERMINAL_PROMPT": "0", "HOME": str(root)}
    if env:
        clean.update(env)
    result = subprocess.run(["git", "-C", str(root), *args], stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=clean, check=False)
    if result.returncode:
        raise RevisionError(result.stderr.decode("utf-8", "replace").strip() or "Git operation failed")
    return result.stdout.decode("ascii", "strict").strip()


def prepare_snapshot(config: dict, state: Path, sha: str) -> Path:
    temp = Path(tempfile.mkdtemp(prefix=".cloud-revision-", dir=config["snapshotRoot"]))
    try:
        env = {"GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_TERMINAL_PROMPT": "0", "HOME": os.environ.get("HOME", str(temp))}
        if "SSH_AUTH_SOCK" in os.environ:
            env["SSH_AUTH_SOCK"] = os.environ["SSH_AUTH_SOCK"]
        subprocess.run(["git", "init", "--quiet", "--template=", str(temp)], check=True, env={"PATH": "/usr/bin:/bin:/usr/local/bin", **env}, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        git(temp, "-c", "core.hooksPath=/dev/null", "remote", "add", "origin", config["origin"], env=env)
        git(temp, "-c", "core.hooksPath=/dev/null", "fetch", "--no-tags", "--no-recurse-submodules", "origin", sha, env=env)
        git(temp, "-c", "core.hooksPath=/dev/null", "checkout", "--quiet", "--detach", sha, env=env)
        if git(temp, "rev-parse", "HEAD", env=env) != sha or git(temp, "config", "--local", "--get", "remote.origin.url", env=env) != config["origin"]:
            raise RevisionError("captured source identity differs from the event")
        profile = temp / "scripts/cloud-check/linux-runner.json"
        if profile.exists() or profile.is_symlink():
            if profile.is_symlink():
                raise RevisionError("source runner profile cannot be a symlink")
            try:
                profile_value = json.loads(profile.read_text(encoding="utf-8"))
            except (OSError, UnicodeError, json.JSONDecodeError) as error:
                raise RevisionError("source runner profile is invalid") from error
            if canonical_digest(profile_value) != config["profileSha256"]:
                raise RevisionError("source runner profile differs from trusted enrollment")
        return temp
    except BaseException:
        shutil.rmtree(temp, ignore_errors=True)
        raise


def verifier_env(config: dict) -> dict:
    keep = {"PATH": "/usr/bin:/bin:/usr/local/bin", "HOME": os.environ.get("HOME", "/nonexistent"), "USER": os.environ.get("USER", ""), "LOGNAME": os.environ.get("LOGNAME", ""), "LANG": "C.UTF-8", "GIT_CONFIG_NOSYSTEM": "1", "GIT_TERMINAL_PROMPT": "0"}
    for key in ("XDG_CONFIG_HOME", "XDG_STATE_HOME", "SSH_AUTH_SOCK"):
        if key in os.environ:
            keep[key] = os.environ[key]
    if "XDG_CONFIG_HOME" in keep and "XDG_STATE_HOME" not in keep:
        keep["XDG_STATE_HOME"] = str(effective_state_home())
    return keep


def record_output(stream, job_path: Path, job: dict) -> bytes:
    stream.flush()
    stream.seek(0)
    checksum = hashlib.sha256()
    for block in iter(lambda: stream.read(65536), b""):
        checksum.update(block)
    job["outputSha256"] = checksum.hexdigest()
    job["outputBytes"] = stream.tell()
    stream.seek(max(0, job["outputBytes"] - 1024 * 1024))
    tail = stream.read()
    with tempfile.NamedTemporaryFile(dir=job_path.parent, delete=False) as private_log:
        private_log.write(tail)
    os.replace(private_log.name, job_path.with_suffix(".log"))
    return tail


def has_relevant_receipt(receipt_dir: Path, sha: str, config: dict, command_digest: str,
                         candidate_names: set[str] | None, *, runner: str) -> bool:
    if not receipt_dir.is_dir():
        return False
    names = candidate_names if candidate_names is not None else {path.name for path in receipt_dir.glob("*.json")}
    project_digest = hashlib.sha256(config["origin"].encode()).hexdigest()
    for name in names:
        path = receipt_dir / name
        try:
            info = path.lstat()
            if path.is_symlink() or not stat.S_ISREG(info.st_mode) or info.st_size > MAX_BODY:
                return True
            record = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, UnicodeError, json.JSONDecodeError):
            return True
        if not isinstance(record, dict) or not isinstance(record.get("base"), str) or not SHA.fullmatch(record["base"]):
            return True
        if record["base"] != sha:
            continue
        project = record.get("project")
        workspace = record.get("workspace")
        if ((isinstance(project, str) and project != project_digest)
                or (isinstance(workspace, str) and workspace != config["workspace"])):
            continue
        runs = record.get("runs")
        if not isinstance(runs, list) or len(runs) != 1 or not isinstance(runs[0], dict):
            return True
        recorded_runner = runs[0].get("runner")
        guest = runs[0].get("receipt")
        if not isinstance(recorded_runner, str) or not NAME.fullmatch(recorded_runner):
            return True
        if recorded_runner != runner:
            continue
        if not isinstance(guest, dict):
            return True
        recorded_command = guest.get("commandSha256")
        if isinstance(recorded_command, str) and recorded_command != command_digest:
            continue
        return True
    return False


def confirmed_capacity_wait(job_path: Path, job: dict, config: dict,
                            candidate_receipts: set[str] | None = None) -> bool:
    size = job.get("outputBytes")
    digest = job.get("outputSha256")
    command, _mode = check_argv(config)
    command_digest = hashlib.sha256(json.dumps(command, separators=(",", ":"), ensure_ascii=True).encode("ascii")).hexdigest()
    runner = job.get("runner")
    if (job.get("launcherExit") != 2 or runner not in config["runners"]
            or job.get("profileSha256") != config["profileSha256"] or job.get("commandSha256") != command_digest
            or not isinstance(job.get("sha"), str) or not SHA.fullmatch(job["sha"])
            or has_relevant_receipt(effective_state_home() / config["workspace"] / "cloud-check/receipts",
                                    job["sha"], config, command_digest, candidate_receipts, runner=runner)
            or type(size) is not int
            or size < 1 or size > MAX_CAPACITY_OUTPUT
            or not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest)):
        return False
    log_path = job_path.with_suffix(".log")
    try:
        info = log_path.lstat()
        if log_path.is_symlink() or not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077 or info.st_size != size:
            return False
        output = log_path.read_bytes()
    except OSError:
        return False
    if len(output) != size or not hmac.compare_digest(hashlib.sha256(output).hexdigest(), digest):
        return False
    try:
        lines = output.decode("ascii", "strict").splitlines(keepends=True)
    except UnicodeDecodeError:
        return False
    if len(lines) < 2 or len(lines) > 8193:
        return False
    waiting = re.compile(r"Waiting in line: [0-9]{1,6} ahead for ([A-Za-z0-9][A-Za-z0-9_.-]{0,99})\n\Z", re.ASCII)
    waits = [waiting.fullmatch(line) for line in lines[:-1]]
    if any(match and match.group(1) != runner for match in waits):
        return False
    lines = [line for line, match in zip(lines, [*waits, None]) if match is None]
    if (len(lines) - 1) % 2:
        return False
    archive_digest = None
    dispatch = re.compile(r"Dispatch to ([A-Za-z0-9][A-Za-z0-9_.-]{0,99}) \(archive SHA-256 ([0-9a-f]{64})\)\n\Z", re.ASCII)
    busy = re.compile(r"Runner ([A-Za-z0-9][A-Za-z0-9_.-]{0,99}) (?:is busy|was not reached \(attempt [1-4] of 5\)); checkout not sent\n\Z", re.ASCII)
    for index in range(0, len(lines) - 1, 2):
        dispatch_match = dispatch.fullmatch(lines[index])
        busy_match = busy.fullmatch(lines[index + 1])
        if (dispatch_match is None or busy_match is None
                or dispatch_match.group(1) != runner or busy_match.group(1) != runner
                or archive_digest is not None and dispatch_match.group(2) != archive_digest):
            return False
        archive_digest = dispatch_match.group(2)
    return lines[-1] == "cloud-check: workspace runner pool remained busy until the capacity wait expired\n"


def preserve_terminal_evidence(job_path: Path, job: dict) -> dict:
    keys = ("result", "description", "error", "completedAt", "publishedResult", "launcherExit",
            "outputSha256", "outputBytes", "runner", "profileSha256", "commandSha256")
    evidence = {key: job[key] for key in keys if key in job}
    evidence["log"] = job_path.with_suffix(".terminal.log").name
    source = job_path.with_suffix(".log")
    target = job_path.with_suffix(".terminal.log")
    if source.is_file() and not target.exists():
        with source.open("rb") as original, tempfile.NamedTemporaryFile(dir=job_path.parent, prefix=".terminal-", delete=False) as preserved:
            shutil.copyfileobj(original, preserved)
            preserved.flush()
            os.fsync(preserved.fileno())
            os.fchmod(preserved.fileno(), 0o600)
            temporary = Path(preserved.name)
        os.replace(temporary, target)
    elif target.is_symlink() or target.exists() and (not target.is_file() or target.stat().st_mode & 0o077):
        raise RevisionError("saved terminal log has unsafe permissions")
    if (not target.is_file() or target.stat().st_size != job.get("outputBytes")
            or not hmac.compare_digest(hashlib.sha256(target.read_bytes()).hexdigest(), job.get("outputSha256", ""))):
        raise RevisionError("saved terminal log does not match its recorded digest")
    return evidence


def verification_attempts(job: dict) -> int:
    return max(0, int(job.get("attempts", 0)) - int(job.get("admissionWaits", 0)) - int(job.get("preemptions", 0)))


def queue_ci_signal(config: dict, state: Path, job: dict) -> None:
    if "ciSignal" not in config or not CI_SIGNAL.reportable(job):
        return
    if "ciSignal" in job and job.get("ciSignalTarget", {}).get("ref") == config["ciSignal"]["ref"]:
        return
    CI_SIGNAL.enqueue(config, job, HEADS.job_deliveries(job), load_heads(config, state), verification_attempts(job))


def publish_result(config: dict, state: Path, job_path: Path, job: dict, api: str) -> None:
    if job["result"] in {"success", "failure"} and not CI_SIGNAL.verified_result(job):
        job.update(result="error", description=execution_error(config["mode"]), error="missing verified check exit")
        atomic_json(job_path, job)
    publish_current(config, job["sha"], job["result"], job["description"], api)
    job["publishedResult"] = job["result"]
    queue_ci_signal(config, state, job)
    atomic_json(job_path, job)


def wait_without_reaping(proc: subprocess.Popen):
    return os.waitid(os.P_PID, proc.pid, os.WEXITED | os.WNOWAIT | os.WNOHANG)


def exit_code_from_waitid(status) -> int:
    return int(status.si_status) if status.si_code == os.CLD_EXITED else -int(status.si_status)


def stop_unreaped_group(proc: subprocess.Popen, *, grace_seconds: float) -> int:
    status = wait_without_reaping(proc)
    if status is None:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        except PermissionError:
            proc.terminate()
        deadline = time.monotonic() + grace_seconds
        status = wait_without_reaping(proc)
        while status is None and time.monotonic() < deadline:
            time.sleep(0.05)
            status = wait_without_reaping(proc)
    else:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except (ProcessLookupError, PermissionError):
            pass
    time.sleep(0.1)
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    except PermissionError:
        if status is None:
            proc.kill()
    reaped = proc.wait()
    if status is not None:
        return exit_code_from_waitid(status)
    return int(reaped if reaped is not None else 0)


def job_superseded_in_flight(config: dict, state: Path, job_path: Path, queue_lock_path: Path, digest: str) -> bool:
    with queue_lock(queue_lock_path):
        current = json.loads(job_path.read_text(encoding="utf-8"))
        heads = load_heads(config, state)
        return current.get("superseded") is True or HEADS.is_superseded(current, heads, digest)


def execute_launcher(launcher_args: list[str], snapshot: Path, config: dict, state: Path,
                     job_path: Path, queue_lock_path: Path, job: dict, digest: str, *,
                     on_poll: Callable[[], None] | None = None) -> tuple[int, bytes, bool]:
    if not hasattr(os, "waitid") or not hasattr(os, "WNOWAIT"):
        raise RevisionError("safe launcher group supervision requires waitid(WNOWAIT)")
    with tempfile.NamedTemporaryFile(dir=state, prefix=job_path.stem + ".active-") as output:
        proc = subprocess.Popen(
            launcher_args,
            cwd=snapshot,
            env=verifier_env(config),
            stdout=output,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        preempted = False
        timed_out = False
        exit_code = 0
        deadline = time.monotonic() + LAUNCHER_TIMEOUT_SECONDS
        next_check = time.monotonic() + PREEMPT_POLL_SECONDS
        try:
            while True:
                status = wait_without_reaping(proc)
                if status is not None:
                    exit_code = stop_unreaped_group(proc, grace_seconds=0.2)
                    break
                now = time.monotonic()
                if now >= deadline:
                    timed_out = True
                    exit_code = stop_unreaped_group(proc, grace_seconds=2.0)
                    break
                if now >= next_check:
                    if job_superseded_in_flight(config, state, job_path, queue_lock_path, digest):
                        preempted = True
                        exit_code = stop_unreaped_group(proc, grace_seconds=2.0)
                        break
                    if on_poll is not None:
                        try:
                            on_poll()
                        except Exception as error:
                            print(f"cloud-revision: CI delivery poll failed: {type(error).__name__}", file=sys.stderr)
                    next_check = time.monotonic() + PREEMPT_POLL_SECONDS
                time.sleep(min(0.05, max(0.0, min(deadline, next_check) - time.monotonic())))
        except BaseException:
            if proc.returncode is None:
                stop_unreaped_group(proc, grace_seconds=1.0)
            raise
        output_bytes = record_output(output, job_path, job)
        if timed_out:
            raise subprocess.TimeoutExpired(launcher_args, LAUNCHER_TIMEOUT_SECONDS)
        return exit_code, output_bytes, preempted


def is_capacity_wait_recoverable(job_path: Path, job: dict, config: dict) -> bool:
    return (job.get("result") == "error" and job.get("publishedResult") == "error"
            and job.get("error") == "RevisionError: cloud launcher returned no receipt"
            and "receiptSha256" not in job and confirmed_capacity_wait(job_path, job, config))


def command_sha256(check: list[str]) -> str:
    return hashlib.sha256(json.dumps(check, separators=(",", ":"), ensure_ascii=True).encode("ascii")).hexdigest()


def verified_tree(config: dict, state: Path, tree: str, command_digest: str) -> dict | None:
    digest, oldest, verified = config_digest(config), int(time.time()) - REUSE_MAX_AGE_SECONDS, None
    for path in sorted((state / "jobs").glob("*.json")):
        try:
            job = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, UnicodeError, json.JSONDecodeError):
            continue
        if not isinstance(job, dict) or job.get("tree") != tree or job.get("configDigest") != digest:
            continue
        if job.get("result") == "failure":
            return None
        if (job.get("result") == "success" and "reusedFrom" not in job and CI_SIGNAL.verified_result(job)
                and job.get("profileSha256") == config["profileSha256"] and job.get("commandSha256") == command_digest
                and isinstance(job.get("sha"), str) and SHA.fullmatch(job["sha"])
                and type(job.get("completedAt")) is int and job["completedAt"] >= oldest):
            verified = job
    return verified


def run_job(config: dict, state: Path, job_path: Path, api: str, assigned_runner: str | None, leases: ExitStack, *,
            on_poll: Callable[[], None] | None = None) -> bool | None:
    queue_lock_path = job_path.with_suffix(".queue.lock")
    with leases:
        with queue_lock(queue_lock_path):
            job = json.loads(job_path.read_text(encoding="utf-8"))
            sha = job["sha"]
            digest = config_digest(config)
            if job.get("configDigest") != digest:
                raise RevisionError("queued event belongs to a different enrollment")
            heads = load_heads(config, state)
            if assigned_runner is not None and is_capacity_wait_recoverable(job_path, job, config):
                if HEADS.sha_superseded(job, heads, digest):
                    return None
                evidence = preserve_terminal_evidence(job_path, job)
                publish_current(config, sha, "pending", "Cloud verification queued", api)
                job.setdefault("terminalEvidence", evidence)
                job["admissionWaits"] = int(job.get("admissionWaits", 0)) + 1
                for key in ("result", "description", "error", "completedAt", "publishedResult"):
                    job.pop(key, None)
                job["pendingPublished"] = True
                atomic_json(job_path, job)
            if job.get("result") in {"success", "failure", "error"}:
                if job.get("publishedResult") != job["result"]:
                    publish_result(config, state, job_path, job, api)
                return False
            if job.get("superseded") is True or HEADS.is_superseded(job, heads, digest):
                apply_superseded(config, job_path, job, api)
                return False
            if assigned_runner is None:
                return False
            if verification_attempts(job) >= MAX_ATTEMPTS:
                job["result"] = "error"
                job["description"] = "Cloud verification could not complete"
                job["error"] = "retry limit reached"
                job["completedAt"] = int(time.time())
                atomic_json(job_path, job)
                publish_result(config, state, job_path, job, api)
                return False
            if not job.get("pendingPublished"):
                try:
                    publish_current(config, sha, "pending", "Cloud verification queued", api)
                    job["pendingPublished"] = True
                except (OSError, URLError, HTTPError, RevisionError):
                    pass
            job["attempts"] = int(job.get("attempts", 0)) + 1
            job["startedAt"] = int(time.time())
            job["runner"] = assigned_runner
            atomic_json(job_path, job)
        preempted = False
        validated_capacity_wait = False
        try:
            if launcher_digest(Path(config["launcher"])) != config["launcherSha256"]:
                raise RevisionError("installed launcher changed after enrollment")
            check, mode = check_argv(config)
            launcher_args = [config["launcher"], "--runner", assigned_runner]
            if mode == "command":
                launcher_args.extend(["--project-command", "--", *check])
            snapshot = prepare_snapshot(config, state, sha)
            try:
                job["tree"] = git(snapshot, "rev-parse", "HEAD^{tree}")
                verified = verified_tree(config, state, job["tree"], command_sha256(check))
                if verified is None:
                    receipt_dir = effective_state_home() / config["workspace"] / "cloud-check/receipts"
                    prior_receipts = {path.name for path in receipt_dir.iterdir()} if receipt_dir.is_dir() else set()
                    exit_code, output_bytes, preempted = execute_launcher(
                        launcher_args, snapshot, config, state, job_path, queue_lock_path, job, digest, on_poll=on_poll,
                    )
            finally:
                shutil.rmtree(snapshot, ignore_errors=True)
            if verified is not None:
                job["profileSha256"] = config["profileSha256"]
                job["commandSha256"] = command_sha256(check)
                job["result"] = "success"
                job["description"] = f"Cloud verification passed on identical files at {verified['sha'][:12]}"
                job["reusedFrom"] = verified["sha"]
                job["receiptSha256"] = verified["receiptSha256"]
                job["checkExit"] = verified["checkExit"]
            elif not preempted:
                job["launcherExit"] = exit_code
                job["profileSha256"] = config["profileSha256"]
                job["commandSha256"] = command_sha256(check)
                current_receipts = {path.name for path in receipt_dir.iterdir()} if receipt_dir.is_dir() else set()
                candidate_receipts = {name for name in current_receipts - prior_receipts if name.endswith(".json")}
                if confirmed_capacity_wait(job_path, job, config, candidate_receipts):
                    validated_capacity_wait = True
                else:
                    record = verify_receipt(config, sha, exit_code, output_bytes, check, mode, prior_receipts,
                                            runner=assigned_runner)
                    job["checkExit"] = record["runs"][0]["receipt"]["exit"]
                    job["result"] = "success" if exit_code == 0 else "failure"
                    job["description"] = "Cloud verification passed" if exit_code == 0 else "Cloud verification failed"
                    job["receiptSha256"] = hashlib.sha256(json.dumps(record, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
        except Exception as error:
            preempted = False
            job["result"] = "error"
            job["profileSha256"] = config["profileSha256"]
            job["description"] = str(error) if isinstance(error, UnconfirmedExecution) else "Cloud verification could not complete"
            job["error"] = f"{type(error).__name__}: {str(error)[:500]}"
        with queue_lock(queue_lock_path):
            current = json.loads(job_path.read_text(encoding="utf-8"))
            heads = load_heads(config, state)
            superseded_now = current.get("superseded") is True or HEADS.is_superseded(current, heads, digest)
            if preempted or superseded_now:
                for key in ("attempts", "startedAt", "outputSha256", "outputBytes"):
                    if key in job:
                        current[key] = job[key]
                current["preemptions"] = int(current.get("preemptions", 0)) + 1
                current["lastPreemptedAt"] = int(time.time())
                for key in ("result", "description", "error", "completedAt", "publishedResult"):
                    current.pop(key, None)
                if superseded_now:
                    apply_superseded(config, job_path, current, api)
                else:
                    atomic_json(job_path, current)
                return False
            if validated_capacity_wait:
                job["admissionWaits"] = int(job.get("admissionWaits", 0)) + 1
                job["lastAdmissionWaitAt"] = int(time.time())
                for key in ("result", "description", "error", "completedAt", "publishedResult"):
                    job.pop(key, None)
            else:
                job["completedAt"] = int(time.time())
            for key, value in job.items():
                if key != "deliveries":
                    current[key] = value
            atomic_json(job_path, current)
            if not validated_capacity_wait:
                publish_result(config, state, job_path, current, api)
    return validated_capacity_wait


run_jobs = partial(HEADS.run_pending, run_job=run_job, is_capacity_wait_recoverable=is_capacity_wait_recoverable, deps=HEADS_DEPS)


def run_pending(config: dict, state: Path, api: str, *, send_report=CI_SIGNAL.post, **options) -> int:
    if "ciSignal" not in config:
        return run_jobs(config, state, api, **options)
    deliver = partial(CI_SIGNAL.deliver_pending, config, state, HEADS, HEADS_DEPS, queue_lock, send_report, settled={})
    verify = options.pop("run_job", partial(run_job, on_poll=deliver))

    def run_and_deliver(*args):
        try:
            return verify(*args)
        finally:
            deliver()

    deliver()
    return run_jobs(config, state, api, run_job=run_and_deliver, **options)


def receive(config: dict, state: Path, body: bytes, headers: dict[str, str], api: str, *, update_heads: bool = True) -> tuple[int, str]:
    headers = {key.lower(): value for key, value in headers.items()}
    secret = private_file(Path(config["webhookSecretFile"]))
    signature = headers.get("x-hub-signature-256", "")
    expected = "sha256=" + hmac.new(secret, body, hashlib.sha256).hexdigest()
    if not hmac.compare_digest(signature, expected):
        return 401, "invalid signature"
    try:
        payload = json.loads(body)
        delivery = headers.get("x-github-delivery", "")
        if not NAME.fullmatch(delivery):
            raise RevisionError("invalid delivery id")
        accepted = event_from(payload, headers.get("x-github-event", ""), config)
        if accepted is None:
            return 202, "ignored"
        if accepted["event"] == "pull_request_closed":
            update_heads_for_event(config, state, accepted)
            return 202, "closed"
        accepted["delivery"], accepted["configDigest"] = delivery, config_digest(config)
        queue = state / "jobs" / (hashlib.sha256((config_digest(config) + accepted["sha"]).encode()).hexdigest() + ".json")
        worker = HEADS.try_lease(queue.with_suffix(".worker.lock"), error_cls=RevisionError, heal_mode=True)
        with worker as can_republish, queue_lock(queue.with_suffix(".queue.lock")):
            current = json.loads(queue.read_text(encoding="utf-8")) if queue.exists() else None
            delivery_record = {key: accepted[key] for key in ("delivery", "event", "ref", "sha", "receivedAt", "receivedAtNs", "headRef") if key in accepted}
            deliveries = current.setdefault("deliveries", []) if current is not None else []
            matching = next((item for item in deliveries if item.get("delivery") == delivery), None)
            is_new_delivery = current is None or matching is None
            if update_heads and is_new_delivery:
                update_heads_for_event(config, state, accepted)
            if current is None:
                check, _mode = check_argv(config)
                command_hash = hashlib.sha256(json.dumps(check, separators=(",", ":"), ensure_ascii=True).encode("ascii")).hexdigest()
                current = {**accepted, "attempts": 0, "admissionWaits": 0, "profileSha256": config["profileSha256"],
                           "commandSha256": command_hash, "deliveries": [delivery_record]}
                if len(config["runners"]) == 1:
                    current["runner"] = config["runner"]
            else:
                reactivate = current.get("superseded") is True and current.get("result") not in {"success", "failure", "error"}
                if reactivate and update_heads and not is_new_delivery:
                    reactivate = False
                elif reactivate and not update_heads:
                    heads = load_heads(config, state)
                    reactivate = heads is None or accepted["sha"] in active_head_shas(heads)
                if reactivate:
                    for key in ("superseded", "supersededAt", "supersededPublished", "pendingPublished"):
                        current.pop(key, None)
                    current["receivedAt"], current["receivedAtNs"] = accepted["receivedAt"], accepted["receivedAtNs"]
                if matching is None:
                    first_push = ("ciSignal" in config and CI_SIGNAL.base_push(config, accepted)
                                  and not any(CI_SIGNAL.base_push(config, item) for item in deliveries))
                    deliveries.append(delivery_record)
                    if first_push:
                        queue_ci_signal(config, state, current)
                elif reactivate:
                    matching.update(receivedAt=accepted["receivedAt"], receivedAtNs=accepted["receivedAtNs"],
                                    **({"headRef": delivery_record["headRef"]} if "headRef" in delivery_record else {}))
                elif "headRef" in delivery_record and "headRef" not in matching:
                    matching["headRef"] = delivery_record["headRef"]
            atomic_json(queue, current)
            try:
                result = current.get("result") if current.get("result") in {"success", "failure", "error"} else "pending"
                if result == "pending" and not current.get("superseded") and not current.get("pendingPublished"):
                    publish_current(config, accepted["sha"], result, current.get("description", "Cloud verification queued"), api)
                    current["pendingPublished"] = True
                    atomic_json(queue, current)
                elif can_republish and result != "pending" and current.get("publishedResult") != result:
                    publish_result(config, state, queue, current, api)
            except (OSError, URLError, HTTPError, RevisionError):
                pass
        return 202, "queued"
    except (ValueError, TypeError, KeyError, RevisionError) as error:
        return 400, str(error)


def main() -> int:
    parser = argparse.ArgumentParser(description="Receive and verify enrolled pushed revisions")
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--once", action="store_true")
    parser.add_argument("--serve", action="store_true")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8418)
    parser.add_argument("--api", default="https://api.github.com")
    args = parser.parse_args()
    try:
        config = load_config(args.config)
        state = state_dir(config)
        pin_enrollment(config, state)
        if args.once:
            return 1 if run_pending(config, state, args.api) else 0
        if not args.serve or args.host != "127.0.0.1" or not (1 <= args.port <= 65535):
            raise RevisionError("choose --once or --serve on loopback")

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                if self.path != "/github-webhook":
                    self.send_error(404)
                    return
                length = int(self.headers.get("Content-Length", "-1"))
                if length < 0 or length > MAX_BODY:
                    self.send_error(413)
                    return
                status, body = receive(config, state, self.rfile.read(length), dict(self.headers.items()), args.api)
                encoded = body.encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(encoded)))
                self.end_headers()
                self.wfile.write(encoded)

            def log_message(self, _format: str, *_args: object) -> None:
                return

        ThreadingHTTPServer((args.host, args.port), Handler).serve_forever()
        return 0
    except Exception as error:
        print(f"cloud-revision: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
