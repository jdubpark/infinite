import ctypes
import errno
import hashlib
import os
import pathlib
import re
import secrets
import select
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tarfile
import tempfile
import time

os.umask(0o022)
allowed = {"worker.py", "project.py", "npm-shell.sh", "toolchain.json", "snapshot.json", "source.pack", "working-tree.tar"}
interrupted = 0
reading_frame = False
capacity_socket = None
slot = sys.argv[2] if len(sys.argv) > 2 else "full"
job_deadline = None
timed_out = False
BUSY_LINE = "INFINITE-CHECK-BUSY-v1"
READY_LINE = "INFINITE-CHECK-READY-v3"
DEFAULT_FRAME_READ_TIMEOUT = 120.0
FOCUSED_SLOTS = 2
FOCUSED_FREE_KIB = 2 * 1024 * 1024
JOB_SECONDS = {"full": 2 * 60 * 60, "focused": 30 * 60}
TIMED_OUT = 124
def admit_workspace():
    if len(sys.argv) not in (2, 3) or slot not in JOB_SECONDS:
        raise RuntimeError("missing workspace selection")
    expected = sys.argv[1]
    if expected != "-" and not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}", expected):
        raise RuntimeError("invalid workspace selection")
    try:
        descriptor = os.open("/etc/infinite-check-workspace", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        if expected != "-":
            raise RuntimeError("runner has no workspace binding")
    else:
        with os.fdopen(descriptor, "rb") as marker:
            info = os.fstat(marker.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
                raise RuntimeError("runner workspace binding is not administrator-owned")
            label = expected.encode("ascii")
            if expected == "-" or marker.read(66) not in (label, label + b"\n"):
                raise RuntimeError("runner does not belong to the selected workspace")

def available_memory():
    for row in pathlib.Path("/proc/meminfo").read_text().splitlines():
        if row.startswith("MemAvailable:"):
            return int(row.split()[1])
    return 0

def reserve_capacity(expected):
    """Hold a guest-wide, kernel-released reservation for this workspace."""
    name = "\0infinite-check-capacity-" + hashlib.sha256(expected.encode("ascii")).hexdigest()
    names = [name]
    if slot == "focused":
        if available_memory() < FOCUSED_FREE_KIB:
            return None
        names = [f"{name}-focused-{index}" for index in range(FOCUSED_SLOTS)]
    for candidate in names:
        reservation = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            reservation.bind(candidate)
            return reservation
        except OSError as error:
            reservation.close()
            if error.errno != errno.EADDRINUSE:
                raise
    return None

def out_of_time():
    global timed_out
    timed_out = job_deadline is not None and time.monotonic() > job_deadline
    return timed_out

def on_signal(number, _frame):
    global interrupted
    interrupted = number
    if reading_frame:
        raise InterruptedError("interrupted verification frame")
for number in (signal.SIGHUP, signal.SIGINT, signal.SIGTERM):
    signal.signal(number, on_signal)
def parse_frame_timeout():
    raw = os.environ.get("INFINITE_CHECK_FRAME_TIMEOUT")
    if not raw:
        return DEFAULT_FRAME_READ_TIMEOUT
    try:
        value = float(raw)
    except ValueError as error:
        raise RuntimeError("invalid verification frame timeout") from error
    if not (value > 0) or value == float("inf"):
        raise RuntimeError("invalid verification frame timeout")
    return value
def read_frame_bytes(count, timeout_sec):
    global reading_frame
    fd = sys.stdin.buffer.fileno()
    deadline = time.monotonic() + timeout_sec
    chunks = bytearray()
    try:
        reading_frame = True
        while len(chunks) < count:
            if interrupted:
                raise EOFError("interrupted verification frame")
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise EOFError("timed out waiting for verification frame")
            readable, _, _ = select.select([fd], [], [], min(1.0, remaining))
            if interrupted:
                raise EOFError("interrupted verification frame")
            if not readable:
                continue
            chunk = os.read(fd, count - len(chunks))
            if not chunk:
                break
            chunks.extend(chunk)
            deadline = time.monotonic() + timeout_sec
    except InterruptedError:
        raise EOFError("interrupted verification frame")
    finally:
        reading_frame = False
    return bytes(chunks)
def disconnected():
    fd = sys.stdin.buffer.fileno()
    readable, _, _ = select.select([fd], [], [], 0)
    if not readable:
        return False
    extra = os.read(fd, 1)
    if extra:
        raise RuntimeError("unexpected bytes after verification frame")
    return True
def exit_info(status):
    return status.si_status if status.si_code == os.CLD_EXITED else 128 + status.si_status
def stop_group(pid):
    try:
        os.killpg(pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    time.sleep(0.2)
    try:
        os.killpg(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
def await_fallback(child):
    while True:
        status = os.waitid(os.P_PID, child.pid, os.WEXITED | os.WNOWAIT | os.WNOHANG)
        if status is not None:
            code = exit_info(status)
            stop_group(child.pid)
            child.wait()
            return code
        if interrupted or disconnected() or out_of_time():
            number = interrupted or signal.SIGTERM
            try:
                os.killpg(child.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            deadline = time.monotonic() + 7
            while time.monotonic() < deadline:
                status = os.waitid(os.P_PID, child.pid, os.WEXITED | os.WNOWAIT | os.WNOHANG)
                if status is not None:
                    stop_group(child.pid)
                    child.wait()
                    return 128 + number
                time.sleep(0.1)
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            child.wait()
            return 128 + number
        time.sleep(0.1)
def launch_fallback(base, env):
    if not sys.platform.startswith("linux"):
        raise RuntimeError("runner lacks supported process containment")
    prctl = ctypes.CDLL(None, use_errno=True).prctl
    PR_SET_CHILD_SUBREAPER = 36
    if prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), "could not enable child subreaper")
    children = pathlib.Path(f"/proc/self/task/{os.getpid()}/children")
    children.read_text()
    child = subprocess.Popen([sys.executable, "worker.py"], cwd=base, env=env,
                             stdin=subprocess.DEVNULL, start_new_session=True)
    try:
        return await_fallback(child)
    finally:
        while True:
            owned = [int(pid) for pid in children.read_text().split()]
            if not owned:
                break
            for pid in owned:
                try:
                    os.kill(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                os.waitpid(pid, 0)


def cleanup_docker(run_id, base):
    docker = shutil.which("docker")
    socket = pathlib.Path("/var/run/docker.sock")
    if not docker or not socket.is_socket() or not os.access(socket, os.R_OK | os.W_OK):
        return
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": str(base), "DOCKER_HOST": "unix:///var/run/docker.sock"}
    for kind in ("container", "network", "volume", "image"):
        found = set()
        for label in ("com.docker.compose.project", "io.infinite.check"):
            command = [docker, kind, "ls", "-q", "--filter", f"label={label}={run_id}"]
            if kind == "container":
                command.append("--all")
            found.update(subprocess.check_output(command, env=env, text=True, timeout=15).split())
        if found:
            command = [docker, kind, "rm"]
            if kind == "container":
                command.append("--force")
            subprocess.run([*command, *sorted(found)], env=env, check=True, timeout=30, stdout=subprocess.DEVNULL)


def systemd_probe(token, base, env):
    systemctl, systemd_run = shutil.which("systemctl"), shutil.which("systemd-run")
    if not systemctl or not systemd_run or subprocess.run([systemctl, "--user", "is-system-running"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode:
        return None
    probe = [systemd_run, "--user", "--quiet", "--wait", "--collect", "--pipe",
             "--unit=iv-" + token + "-probe.service", "--property=KillMode=control-group",
             "--property=TimeoutStopSec=5s", "--working-directory=" + str(base)]
    probe.extend("--setenv=" + key + "=" + value for key, value in env.items())
    probe.extend(["--", shutil.which("true") or "/usr/bin/true"])
    check = subprocess.run(probe, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
    return (systemctl, systemd_run) if check.returncode == 0 else None
def launch_systemd(base, env, token, systemd):
    systemctl, systemd_run = systemd
    unit = "iv-" + token + ".service"
    command = [systemd_run, "--user", "--quiet", "--wait", "--collect", "--pipe",
               "--unit=" + unit, "--property=KillMode=control-group",
               "--property=TimeoutStopSec=5s", f"--property=RuntimeMaxSec={JOB_SECONDS[slot] + 60}",
               "--working-directory=" + str(base)]
    command.extend("--setenv=" + key + "=" + value for key, value in env.items())
    command.extend(["--", sys.executable, "worker.py"])
    child = subprocess.Popen(command, cwd=base, stdin=subprocess.DEVNULL)
    while child.poll() is None:
        if interrupted or disconnected() or out_of_time():
            subprocess.run([systemctl, "--user", "stop", unit], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
            try:
                return child.wait(timeout=7), True
            except subprocess.TimeoutExpired:
                child.terminate()
                try:
                    return child.wait(timeout=2), True
                except subprocess.TimeoutExpired:
                    child.kill()
                    return child.wait(), True
        time.sleep(0.1)
    return child.returncode, False
try:
    FRAME_READ_TIMEOUT = parse_frame_timeout()
    admit_workspace()
    capacity_socket = reserve_capacity(sys.argv[1])
    if capacity_socket is None:
        print(BUSY_LINE, flush=True)
        raise SystemExit(75)
    if interrupted:
        raise SystemExit(128 + interrupted)
    print(READY_LINE, flush=True)
    header = read_frame_bytes(8, FRAME_READ_TIMEOUT)
    if len(header) != 8:
        raise EOFError("missing verification frame")
    size = int.from_bytes(header, "big")
    if size <= 0 or size > 1073741824:
        raise RuntimeError("invalid verification frame size")
    with (
        tempfile.TemporaryDirectory(prefix="iv-", dir="/tmp") as root,
        tempfile.TemporaryDirectory(prefix=".iv-", dir=pathlib.Path.home()) as private_home,
    ):
        base = pathlib.Path(root)
        payload_path = base / "payload.tar.gz"
        with payload_path.open("wb") as output:
            remaining = size
            while remaining:
                chunk = read_frame_bytes(min(1024 * 1024, remaining), FRAME_READ_TIMEOUT)
                if not chunk:
                    raise EOFError("incomplete verification frame")
                output.write(chunk)
                remaining -= len(chunk)
        if interrupted:
            raise SystemExit(128 + interrupted)
        seen = set()
        with tarfile.open(payload_path, mode="r|*") as archive:
            for member in archive:
                if member.name not in allowed or not member.isfile() or member.name in seen:
                    raise RuntimeError("invalid verification payload")
                source = archive.extractfile(member)
                if source is None:
                    raise RuntimeError("invalid verification payload")
                with source, (base / member.name).open("wb") as target:
                    shutil.copyfileobj(source, target)
                seen.add(member.name)
        if seen != allowed:
            raise RuntimeError("incomplete verification payload")
        env = {key: os.environ[key] for key in ("HOME", "PATH", "LANG", "LC_ALL", "TZ", "ANDROID_HOME", "ANDROID_SDK_ROOT", "JAVA_HOME") if key in os.environ}
        token = secrets.token_hex(16)
        run_id = "iv-" + token
        env["INFINITE_CHECK_RUN_ID"] = run_id
        env["INFINITE_CHECK_HOME"] = private_home
        systemd = systemd_probe(token, base, env)
        job_deadline = time.monotonic() + JOB_SECONDS[slot]
        try:
            if systemd:
                code, cancelled = launch_systemd(base, env, token, systemd)
            else:
                code = launch_fallback(base, env)
                cancelled = bool(interrupted)
        finally:
            cleanup_docker(run_id, base)
        if timed_out:
            sys.stderr.write(f"remote bootstrap: the {slot} job passed its {JOB_SECONDS[slot]} second limit\n")
            code = TIMED_OUT
        elif cancelled and not code:
            code = 128 + (interrupted or signal.SIGTERM)
        raise SystemExit(code)
except (EOFError, OSError, RuntimeError, tarfile.TarError, subprocess.SubprocessError) as error:
    sys.stderr.write("remote bootstrap: " + str(error) + "\n")
    raise SystemExit(2)
finally:
    if capacity_socket is not None:
        capacity_socket.close()
