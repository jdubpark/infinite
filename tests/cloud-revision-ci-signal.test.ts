import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const controller = fileURLToPath(new URL("../scripts/cloud-revision.py", import.meta.url));

function exercise(t: TestContext, scenario: string, mode = "command") {
  const dir = mkdtempSync(join(tmpdir(), "revision-ci-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "key"), randomBytes(32), { mode: 0o600 });
  execFileSync("python3", ["-c", `
import fcntl, hashlib, hmac, importlib.util, json, os, random, sys, tempfile, time, uuid
from pathlib import Path
from unittest.mock import patch
spec = importlib.util.spec_from_file_location("revision", sys.argv[1])
rev = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rev)
ci = rev.CI_SIGNAL
root, mode = Path(sys.argv[2]), sys.argv[3]
os.environ["XDG_STATE_HOME"] = str(root)
key = root / "key"
ref = "refs/heads/main"
repo = {"full_name": "fixture/project"}
signal = dict(url="http://127.0.0.1/ci/v1/report", producer="ci", projectId="project",
              workflow="cloud-revision", secretFile=str(key), ref=ref)
config = dict(repository=repo["full_name"], origin="fixture", workspace="sample", runner="guest", runners=["guest"],
              refs=[ref], mode=mode, command={"command": ["check"], "npm": ["npm", "run", "check"], "compose": []}[mode],
              profileSha256=rev.canonical_digest({}), launcher=sys.argv[1], launcherSha256=rev.launcher_digest(Path(sys.argv[1])),
              context="check", stateDirectory=str(root / "state"), webhookSecretFile=str(key), ciSignal=signal)
state = rev.state_dir(config)
receipts = root / "sample/cloud-check/receipts"
receipts.mkdir(mode=0o700, parents=True)
base = "a" * 40
events = []
now = 1700000000
time.time = lambda: now
def path(sha=base):
    return state / "jobs" / (hashlib.sha256((rev.config_digest(config) + sha).encode()).hexdigest() + ".json")
def job(sha=base):
    return json.loads(path(sha).read_bytes())
def receive(sha, branch=None):
    event = "pull_request" if branch else "push"
    payload = dict(repository=repo, ref=ref, after=sha)
    if branch:
        payload.update(action="opened", pull_request=dict(base=dict(ref="main", repo=repo), head=dict(ref=branch, sha=sha, repo=repo)))
    body = json.dumps(payload).encode()
    headers = {"x-github-delivery": str(uuid.uuid4()), "x-github-event": event,
               "x-hub-signature-256": "sha256=" + hmac.new(rev.private_file(key), body, hashlib.sha256).hexdigest()}
    assert rev.receive(config, state, body, headers, "")[0] == 202
def snapshot(config, state, sha):
    events.append(("start", sha))
    return Path(tempfile.mkdtemp(dir=root, prefix=sha))
execute_launcher = rev.execute_launcher
def launch(args, snapshot, config, state, job_path, lock, job, digest, *, on_poll=None):
    sha = job["sha"]
    guest = dict(base=sha, envelope=sha, snapshot=sha, exit=1, mode=mode, commandSha256=job["commandSha256"],
                 profile={}, machine="machine", engine="engine", **proof)
    guest.update(overrides)
    receipt = dict(version=1, workspace=config["workspace"], project=hashlib.sha256(config["origin"].encode()).hexdigest(),
                   current=True, base=sha, worktreeChanges=0, exit=1, envelope=sha, runs=[dict(runner="guest", exit=1, receipt=guest)])
    file = receipts / (sha + ".json")
    rev.atomic_json(file, receipt)
    return 1, ("RECEIPT " + str(file)).encode(), False
proof = {"npm": dict(lock="a"*64, node="22.14.0", npm="10.9.8"),
         "compose": dict(executed=True, **dict.fromkeys(("recipe", "compose", "images", "stdout"), "a"*64)), "command": {}}[mode]
overrides = {}
rev.prepare_snapshot = snapshot
rev.git = lambda directory, *args: directory.name[:40]
rev.execute_launcher = launch
rev.publish_current = lambda config, sha, result, description, api: events.append((result, sha))
def send(request):
    sha = json.loads(request.data)["headSha"]
    with path(sha).with_suffix(".queue.lock").open() as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    events.append(("send", sha))
    return 409, {}
def run(post=send):
    assert rev.run_pending(config, state, "", send_report=post) == 0
${scenario}
`, controller, dir, mode], { stdio: "pipe", timeout: 30_000 });
}

test("CI delivers a new result between jobs and retries a due 409 before the next job starts", t => {
  exercise(t, `
behind, fresh = "b"*40, "c"*40
receive(behind, "behind")
receive(base)
run()
assert events.index(("failure", base)) < events.index(("send", base)) < events.index(("start", behind)), events
assert job()["ciSignal"]["nextTryAt"] == now + 30
events.clear()
now += 30
receive(fresh, "fresh")
run()
assert events.index(("send", base)) < events.index(("start", fresh)), events
assert job()["ciSignal"]["tries"] == 2
`);
});

test("CI retries and settles a 409 while the next launcher is still waiting for release", t => {
  exercise(t, `
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, HTTPServer

other = "b" * 40
started, release = root / "started", root / "release"
requests = []
class Host(BaseHTTPRequestHandler):
    def do_POST(self):
        requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
        self.send_response_only(409 if len(requests) == 1 else 200)
        self.end_headers()
        self.wfile.write(b'{"outcome":"recorded"}')

def wait_for(condition):
    deadline = time.monotonic() + 5
    while not condition():
        assert time.monotonic() < deadline, (events, requests, job())
        time.sleep(0.02)

def gated(args, snapshot, *rest, **options):
    result = launch(args, snapshot, *rest, **options)
    if snapshot.name.startswith(base):
        return result
    program = """
import os, sys, time
from pathlib import Path
Path(sys.argv[1]).write_text(str(os.getpid()))
deadline = time.monotonic() + 15
while not Path(sys.argv[2]).exists():
    if time.monotonic() >= deadline:
        sys.exit(2)
    time.sleep(0.02)
print(sys.argv[3])
sys.exit(1)
"""
    command = [sys.executable, "-c", program, str(started), str(release), result[1].decode()]
    return execute_launcher(command, snapshot, *rest, **options)

rev.execute_launcher = gated
receive(other, "topic")
receive(base)
with HTTPServer(("127.0.0.1", 0), Host) as host, ThreadPoolExecutor(2) as pool:
    signal["url"] = f"http://127.0.0.1:{host.server_port}/ci/v1/report"
    pool.submit(host.serve_forever, 0.05)
    pending = pool.submit(run, ci.post)
    try:
        wait_for(lambda: started.exists() and started.stat().st_size)
        report = job()["ciSignal"]
        assert report["state"] == "pending" and report["tries"] == 1 and report["nextTryAt"] == now + 30
        now = report["nextTryAt"]
        wait_for(lambda: job()["ciSignal"]["state"] == "delivered")
        assert len(requests) == 2 and requests[0] == requests[1] and requests[1]["headSha"] == base, requests
        assert job()["ciSignal"]["tries"] == 2 and "result" not in job(other)
        os.kill(int(started.read_text()), 0)
    finally:
        release.touch()
        try:
            pending.result(timeout=10)
        finally:
            host.shutdown()
assert job(other)["publishedResult"] == "failure"
`);
});

test("CI drops expired or retargeted reports even when heads.json is unreadable", t => {
  exercise(t, `
receive(base)
def unavailable(request):
    send(request)
    return 503, {"retryAfterSeconds": 90000}
run(unavailable)
saved = job()
assert saved["ciSignal"]["nextTryAt"] == now + 90000
(state / "heads.json").write_text("{")
first = now
now = first + 86399
events.clear()
run()
assert job() == saved
now = first + 86400
run()
assert job()["ciSignal"]["reason"] == "expired"
rev.atomic_json(path(), saved)
now = first + 1
signal["workflow"] = "replacement"
run()
assert job()["ciSignal"]["reason"] == "target-changed"
assert events == [], events
`);
});

test("CI retries a 409 with the same attempt, honors backoff and expires after 24 hours", t => {
  const seed = 739;
  t.diagnostic(`CI delivery seed ${seed}`);
  exercise(t, `
receive(base)
sent = []
def post(request):
    send(request)
    sent.append(request.data)
    if fault is None:
        raise TimeoutError()
    return fault, {"retryAfterSeconds": hint}
first = now
fault, hint = 409, 75
run(post)
original, = sent
saved = job()
assert saved["ciSignal"]["nextTryAt"] == first + 75
def simulate():
    global now, fault, hint
    rng = random.Random(${seed})
    rev.atomic_json(path(), saved)
    due = first + 75
    faults = [409, 429, 503, None, 503, None, 429]
    rng.shuffle(faults)
    for count, (delay, fault) in enumerate(zip((60, 120, 240, 480, 960, 1800, 1800), faults), 1):
        hint = rng.choice([0, 90, 300])
        sent.clear()
        now = due - rng.randrange(1, 30)
        run(post)
        if sent or job()["ciSignal"]["tries"] != count:
            return "schedule"
        now = due
        run(post)
        report = job()["ciSignal"]
        due += max(delay, hint if fault else 0)
        if len(sent) != 1 or report["tries"] != count + 1 or report["state"] != "pending" or report["nextTryAt"] != due:
            return "schedule"
        if sent != [original]:
            return "identity"
    now = first + 86400
    run(post)
    if job()["ciSignal"].get("reason") != "expired" or len(sent) != 1:
        return "expiry"
    rev.atomic_json(path(), saved)
    now = first + 75
    with patch.dict(signal, workflow="changed"):
        run(post)
    if job()["ciSignal"].get("reason") != "target-changed" or len(sent) != 1:
        return "target"
sign = ci.signed_request
def change_id(config, job, secret):
    retry = dict(job["ciSignal"], reportId=str(uuid.uuid4()))
    return sign(config, dict(job, ciSignal=retry), secret)
assert simulate() is None
for attribute, replacement, invariant in [
    ("backoff", lambda report: 1, "schedule"),
    ("signed_request", change_id, "identity"),
    ("MAX_AGE", 86401, "expiry"),
    ("target", lambda settings: saved["ciSignalTarget"], "target"),
]:
    with patch.object(ci, attribute, replacement):
        observed = simulate()
        assert observed == invariant, (attribute, observed, invariant, ${seed})
`);
});

test("CI rejects unproven failures during publication recovery, shared pushes and pending delivery", t => {
  exercise(t, `
receive(base, "topic")
legacy = dict(job(), result="failure", description="Cloud verification failed", attempts=1,
              launcherExit=1, completedAt=now, receiptSha256="a"*64)
rev.atomic_json(path(), legacy)
run()
assert job()["publishedResult"] == "error" and ("failure", base) not in events, events
legacy["publishedResult"] = "failure"
rev.atomic_json(path(), legacy)
receive(base)
assert "ciSignal" not in job()
pending = dict(job(), ciSignalTarget=ci.target(signal), ciSignal=dict(state="pending", conclusion="failure", attempt=1, tries=0))
rev.atomic_json(path(), pending)
run()
assert job()["ciSignal"]["state"] == "dropped"
assert ("send", base) not in events
`, "compose");
});

test("CI requires the enrolled mode, integer exit and complete mode-specific execution evidence", t => {
  for (const mode of ["npm", "command", "compose"]) {
    exercise(t, `
faults = [dict(exit=True), dict(exit=1.0), dict(mode="other")]
for field in proof:
    faults.append({field: "" if field in ("node", "npm") else "A"*64})
for index, overrides in enumerate(faults):
    sha = format(index + 1, "040x")
    receive(sha)
    run()
    assert job(sha)["publishedResult"] == "error" and "ciSignal" not in job(sha), (mode, overrides, job(sha))
assert all(event != "send" for event, sha in events)
`, mode);
  }
});

test("CI classifies Compose digests without explicit execution proof as an error and sends no report", t => {
  exercise(t, `
del proof["executed"]
for index, overrides in enumerate([{}, {"executed": False}, {"executed": 1}]):
    sha = format(index + 1, "040x")
    receive(sha)
    run()
    assert job(sha)["publishedResult"] == "error" and "ciSignal" not in job(sha), job(sha)
    assert job(sha)["description"] == rev.execution_error("compose")
assert all(event != "send" for event, sha in events), events
`, "compose");
});
