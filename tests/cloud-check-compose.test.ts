import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const runtime = fileURLToPath(new URL("../scripts/cloud-check/", import.meta.url));

test("Compose records proof only for a matching container exit and always attempts cleanup", () => {
  execFileSync("python3", ["-c", `
import hashlib, json, platform, re, subprocess, sys, tempfile
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import project

target = "linux/amd64" if platform.machine() == "x86_64" else "linux/arm64"
run_id = "iv-" + "a" * 32
image = "busybox@sha256:" + "b" * 64
config = dict(services=dict(test=dict(image=image, platform=target)))
exited = dict(Status="exited", Running=False, Error="", StartedAt="2026-01-01T00:00:01.123456789Z", ExitCode=17)

def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()

def check(state, *, code=17, proven=False, cleanup_error=False):
    names, removed = [], []
    def run(command, **kwargs):
        if command[1:3] == ["image", "inspect"]:
            return ("sha256:" + "c" * 64 + " " + target).encode()
        assert "config" in command, command
        return json.dumps(config).encode()
    def execute(command, **kwargs):
        if command[1] == "compose" and "pull" in command:
            return 0, b"", b""
        if command[1] == "compose" and "run" in command:
            if "--name" in command and "--rm" not in command:
                names.append(command[command.index("--name") + 1])
            kwargs["stdout_digest"].update(b"result")
            return code, b"", b""
        if command[1] == "inspect":
            assert names == [command[2]] and "{{json .State}}" in command
            if state is None:
                return 1, b"", b"no such container"
            if isinstance(state, Exception):
                raise state
            return 0, state if isinstance(state, bytes) else json.dumps(state).encode(), b""
        assert command[1:3] == ["rm", "-f"], command
        removed.append(command[3])
        if cleanup_error:
            raise OSError("cleanup failed")
        return 0, b"", b""
    receipt = {}
    result = project.execute_project(checkout=root, cwd=root, argv=["sh", "verify.sh"], pin={"mode": "compose"},
                                     run_id=run_id, env={}, run=run, execute=execute, sha256_file=digest, receipt=receipt)
    assert result == code, (state, result)
    if proven:
        assert receipt["executed"] is True
        assert all(re.fullmatch("[a-f0-9]{64}", receipt[key]) for key in ("recipe", "compose", "images", "stdout"))
        assert receipt["stdout"] == hashlib.sha256(b"result").hexdigest()
    else:
        assert receipt.keys().isdisjoint({"executed", "recipe", "compose", "images", "stdout"}), (state, receipt)
    assert removed == names == [run_id + "-run"], (names, removed)

with tempfile.TemporaryDirectory() as temp:
    root = Path(temp)
    (root / ".infinite").mkdir()
    (root / ".infinite/check.json").write_text(json.dumps(dict(version=1, composeFile="compose.json", service="test", platform=target)))
    (root / "compose.json").write_text(json.dumps(config))
    check(None, code=1, cleanup_error=True)
    for state in [b"{", [], OSError(), subprocess.CalledProcessError(1, "docker"), dict(exited, Status="created"),
                  dict(exited, Running=True), dict(exited, StartedAt=""), dict(exited, StartedAt="invalid"),
                  dict(exited, StartedAt="0001-01-01T00:00:00Z"),
                  dict(exited, Error="exec: check not found"), dict(exited, ExitCode=2), dict(exited, ExitCode=17.0)]:
        check(state)
    check(dict(exited, ExitCode=True), code=1)
    check(exited, proven=True)
    check(dict(exited, ExitCode=0), code=0, proven=True, cleanup_error=True)
    check(dict(exited, ExitCode=143), code=-15, proven=True)
`, runtime], { stdio: "pipe", timeout: 10_000 });
});
