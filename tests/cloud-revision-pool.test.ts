import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const controller = fileURLToPath(new URL("../scripts/cloud-revision.py", import.meta.url));
const primary = "fixture-runner";
const secondary = "fixture-runner-2";
const runners = [primary, secondary];
const loopback = "127.0.0.1";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));

const launcherSource = `#!/usr/bin/env python3
import hashlib, json, os, signal, subprocess, sys, tempfile, time
from pathlib import Path

root = Path(os.environ["XDG_STATE_HOME"])
sha = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
origin = subprocess.check_output(["git", "remote", "get-url", "origin"], text=True).strip()
runner = sys.argv[sys.argv.index("--runner") + 1]
other = "${primary}" if runner == "${secondary}" else "${secondary}"
mode = (root / sha).read_text()
if mode == "busy " + runner:
    mode = "busy"
with (root / "calls").open("a") as calls:
    print(sha, runner, file=calls)

def wait_for(path):
    deadline = time.monotonic() + 30
    while not path.exists():
        if time.monotonic() >= deadline:
            raise SystemExit("missing " + path.name)
        time.sleep(0.02)

def stopped(signum, frame):
    (root / (sha + ".stopped")).touch()
    raise SystemExit(143)

if mode.startswith("barrier"):
    ready = root / (runner + ".ready")
    ready.touch(exist_ok=False)
    try:
        wait_for(root / (other + ".ready"))
        (root / (runner + ".seen")).touch()
        wait_for(root / (other + ".seen"))
    finally:
        ready.unlink()
elif mode == "hold":
    signal.signal(signal.SIGTERM, stopped)
    (root / (sha + ".running")).touch()
    wait_for(root / (sha + ".release"))
elif mode == "busy-both":
    if runner == "${secondary}":
        time.sleep(5)
        (root / sha).write_text("pass")
    mode = "busy"
elif mode == "busy-slow":
    time.sleep(5.1)
    mode = "busy"

receipts = root / "fixture-workspace" / "cloud-check" / "receipts"
receipts.mkdir(mode=0o700, parents=True, exist_ok=True)
command = json.dumps(["npm", "run", "check"], separators=(",", ":"))
guest = {"base": sha, "snapshot": sha, "envelope": sha, "exit": 0, "mode": "npm",
         "node": "22.23.1", "npm": "10.9.8", "lock": "b" * 64,
         "commandSha256": hashlib.sha256(command.encode()).hexdigest(), "profile": {},
         "machine": "fixture-machine", "engine": "fixture-engine"}
reported = other if mode in ("barrier-wrong", "barrier-busy", "busy", "busy-once") else runner
receipt = {"version": 1, "current": True, "base": sha, "workspace": "fixture-workspace",
           "project": hashlib.sha256(origin.encode()).hexdigest(), "exit": 0, "worktreeChanges": 0,
           "envelope": sha, "runs": [{"runner": reported, "receipt": guest}]}
with tempfile.NamedTemporaryFile(mode="w", dir=receipts, delete=False) as temp:
    json.dump(receipt, temp)
prefix = "other-check." if mode in ("barrier-busy", "busy", "busy-once") else ""
path = receipts / (prefix + sha + "." + reported + ".json")
os.replace(temp.name, path)
if mode == "barrier-busy":
    (root / sha).write_text("busy " + runner)
if mode == "busy-once":
    (root / sha).write_text("pass")
if mode in ("barrier-busy", "busy", "busy-once", "busy-with-receipt"):
    print("Dispatch to " + runner + " (archive SHA-256 " + "a" * 64 + ")")
    print("Runner " + runner + " is busy; checkout not sent")
    print("cloud-check: workspace runner pool remained busy until the capacity wait expired")
    raise SystemExit(2)
print("RECEIPT " + str(path))
`;

function enrollment(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cloud-revision-pool-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stateDirectory = join(dir, "state");
  const launcher = join(dir, "scripts", "launcher");
  const configPath = join(dir, "config.json");
  mkdirSync(join(dir, "scripts", "cloud-check"), { recursive: true });
  writeFileSync(join(dir, "scripts", "cloud-check", "linux-runner.json"), "{}");
  writeFileSync(launcher, launcherSource, { mode: 0o700 });
  const config = {
    repository: "fixture/project", workspace: "fixture-workspace", origin: join(dir, "origin.git"),
    runner: primary, refs: ["refs/heads/main"], mode: "npm", command: ["npm", "run", "check"],
    context: "cloud/check", profileSha256: sha256("{}"), snapshotRoot: dir, stateDirectory, launcher,
    webhookSecretFile: join(dir, "secret"), githubTokenFile: join(dir, "token"),
  };
  writeFileSync(config.webhookSecretFile, "fixture-secret", { mode: 0o600 });
  writeFileSync(config.githubTokenFile, "fixture-token", { mode: 0o600 });
  const configure = (pool?: unknown) => writeFileSync(configPath, JSON.stringify({ ...config, runners: pool }), { mode: 0o600 });
  const args = [controller, "--config", configPath];
  const env = { ...process.env, XDG_STATE_HOME: dir, NO_PROXY: loopback, no_proxy: loopback };
  const once = (api?: string) => new Promise<{ code: number | string; stderr: string }>(resolve => {
    execFile("python3", [...args, "--once", ...(api ? ["--api", api] : [])],
      { env, encoding: "utf8", timeout: 45000 }, (error, _stdout, stderr) => {
        resolve({ code: error ? error.code ?? 1 : 0, stderr });
      });
  });
  return { dir, config, configure, args, env, once };
}

test("one runner keeps the original enrollment pin and invalid pools fail before scheduling", async t => {
  const { config, configure, once } = enrollment(t);
  configure();
  assert.deepEqual(await once(), { code: 0, stderr: "" });
  const pin = join(config.stateDirectory, "enrollment.json");
  const launcherSha256 = sha256(JSON.stringify([sha256(launcherSource), null, null, null, null, null, null, null, config.profileSha256]));
  const keys = ["command", "context", "launcherSha256", "mode", "origin", "profileSha256", "refs", "repository", "runner", "workspace"];
  const legacyDigest = sha256(JSON.stringify({ ...config, launcherSha256 }, keys));
  assert.equal(readJson(pin).digest, legacyDigest);
  configure([primary]);
  assert.deepEqual(await once(), { code: 0, stderr: "" });
  assert.equal(readJson(pin).digest, legacyDigest);
  for (const invalid of [null, primary, {}, [], [secondary, primary], [primary, primary], [primary, 1], [primary, []],
    [primary, ""], [primary, "../runner"], [primary, "a".repeat(101)]]) {
    configure(invalid);
    const result = await once();
    assert.equal(result.code, 2, JSON.stringify(invalid));
    assert.match(result.stderr, /runners must/);
  }
  configure(runners);
  const changed = await once();
  assert.equal(changed.code, 2);
  assert.match(changed.stderr, /enrollment changed/);
});

test("seeded delayed pushes preserve the newest tip and the time its SHA changed", async t => {
  const { configure, args } = enrollment(t);
  configure();
  const seed = 717;
  t.diagnostic(`push order seed ${seed}`);
  await promisify(execFile)("python3", ["-c", `
import random, runpy, sys, tempfile
from pathlib import Path

controller = runpy.run_path(sys.argv[1])
config = controller["load_config"](Path(sys.argv[3]))
ref = config["refs"][0]

def simulate(state, drop_confirmation):
    rng = random.Random(int(sys.argv[4]))
    for step in range(12):
        sha = "%040x" % (step + 1)
        changed, *stale, confirmed = sorted(rng.sample(range(step * 100, step * 100 + 100), rng.randrange(3, 9)))
        rng.shuffle(stale)
        pushes = [(changed, sha), (confirmed, sha)] + [(at, rng.choice([sha, "f" * 40])) for at in stale]
        for at, revision in pushes:
            event = dict(event="push", ref=ref, sha=revision, receivedAt=1, receivedAtNs=1_000_000_000 + at)
            if not (drop_confirmation and at == confirmed):
                controller["update_heads_for_event"](config, state, event)
            tip = controller["load_heads"](config, state)["branches"][ref]
            if (tip["sha"], tip["updatedAtNs"]) != (sha, 1_000_000_000 + changed):
                return "tip or base time changed", step, at
    return None

with tempfile.TemporaryDirectory() as state:
    failure = simulate(Path(state), False)
    assert failure is None, failure
with tempfile.TemporaryDirectory() as state:
    failure = simulate(Path(state), True)
    assert failure and failure[0] == "tip or base time changed"
`, ...args, String(seed)]);
});

async function waitFor(label: string, ready: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 20000;
  while (!(await ready())) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${label}`);
    await delay(25);
  }
}

async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, loopback, resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return address.port;
}

async function poolHarness(t: TestContext) {
  const { dir, config, configure, args, env, once } = enrollment(t);
  configure(runners);
  execFileSync("git", ["init", "--bare", "--quiet", "--template=", config.origin]);
  const gitWith = (input: string, ...args: string[]) => execFileSync("git", ["-C", config.origin, "-c", "user.name=Fixture",
    "-c", "user.email=fixture@example.invalid", ...args], { encoding: "utf8", input }).trim();
  const git = (...args: string[]) => gitWith("", ...args);
  let sequence = 0;
  const treeOf = (sha: string) => git("rev-parse", `${sha}^{tree}`);
  function revision(mode: "barrier" | "hold" | "pass" | "barrier-wrong" | "barrier-busy" | "busy" | "busy-once"
    | "busy-both" | "busy-slow" | "busy-with-receipt" | `busy ${string}`, sameFilesAs?: string) {
    const label = `revision-${++sequence}`;
    const tree = sameFilesAs ? treeOf(sameFilesAs) : gitWith(`100644 blob ${gitWith(label, "hash-object", "-w", "--stdin")}\tfile\n`, "mktree");
    const sha = git("commit-tree", tree, "-m", label);
    git("update-ref", `refs/heads/${label}`, sha);
    writeFileSync(join(dir, sha), mode);
    return sha;
  }

  const published: Array<{ sha: string; state: string }> = [];
  let failNextPublishes = 0;
  const api = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const sha = req.url?.match(/^\/repos\/fixture\/project\/statuses\/([0-9a-f]+)$/)?.[1];
    if (!sha) return res.writeHead(404).end();
    if (failNextPublishes > 0) {
      failNextPublishes -= 1;
      return res.writeHead(503).end("temporarily unavailable");
    }
    published.push({ sha, state: JSON.parse(body).state });
    res.writeHead(201).end("{}");
  });
  const url = `http://${loopback}:${await listen(api)}`;
  t.after(() => { api.close(); });
  let port = 0;
  let server: ReturnType<typeof spawn> | undefined;
  let stderr = "";
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const reservation = createServer();
    port = await listen(reservation);
    await new Promise<void>(resolve => reservation.close(() => resolve()));
    stderr = "";
    const candidate = spawn("python3", [...args, "--serve", "--port", String(port), "--api", url], { env });
    candidate.stderr.on("data", chunk => { stderr += chunk; });
    const candidateUrl = `http://${loopback}:${port}/github-webhook`;
    let bound = false;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && candidate.exitCode === null) {
      bound = await fetch(candidateUrl, { method: "POST", body: "" }).then(res => res.status === 401, () => false);
      if (bound) break;
      await delay(25);
    }
    if (bound) {
      server = candidate;
      break;
    }
    if (candidate.exitCode === null) candidate.kill("SIGTERM");
  }
  assert.ok(server, stderr || "webhook receiver failed to bind");
  const activeServer = server;
  t.after(async () => {
    if (activeServer.exitCode !== null || activeServer.signalCode !== null) return;
    const exited = new Promise<void>(resolve => activeServer.once("exit", () => resolve()));
    activeServer.kill("SIGTERM");
    await exited;
  });
  const webhook = `http://${loopback}:${port}/github-webhook`;
  const repo = { full_name: config.repository };
  let delivery = 0;
  async function send(sha: string, action?: "opened" | "synchronize" | "closed", ref = "feature") {
    const body = JSON.stringify(action ? {
      repository: repo, action, pull_request: { base: { ref: "main", repo }, head: { ref, sha, repo } },
    } : { repository: repo, ref: "refs/heads/main", after: sha });
    const response = await fetch(webhook, {
      method: "POST", body, headers: {
        "x-github-event": action ? "pull_request" : "push", "x-github-delivery": `delivery-${++delivery}`,
        "x-hub-signature-256": "sha256=" + createHmac("sha256", "fixture-secret").update(body).digest("hex"),
      },
    });
    assert.equal(response.status, 202, await response.text());
  }
  const jobs = join(config.stateDirectory, "jobs");
  const job = (sha: string) => readdirSync(jobs).filter(name => name.endsWith(".json"))
    .map(name => readJson(join(jobs, name))).find(entry => entry.sha === sha);
  const statuses = (sha: string) => published.filter(row => row.sha === sha).map(row => row.state);
  const calls = () => readFileSync(join(dir, "calls"), "utf8").trim().split("\n");
  const running = (sha: string) => waitFor(`launcher for ${sha}`, () => existsSync(join(dir, sha + ".running")));
  const release = (sha: string) => writeFileSync(join(dir, sha + ".release"), "");
  const setMode = (sha: string, mode: "pass" | "busy") => writeFileSync(join(dir, sha), mode);
  const failPublishes = (count: number) => { failNextPublishes = count; };
  const spawnOnce = () => spawn("python3", [...args, "--once", "--api", url], { env });
  const success = (sha: string, runner: string) => {
    const result = job(sha);
    assert.equal(result.runner, runner);
    assert.equal(result.publishedResult, "success", result.error);
    assert.match(result.receiptSha256, /^[0-9a-f]{64}$/);
    const receipt = readJson(join(dir, config.workspace, "cloud-check", "receipts", `${sha}.${runner}.json`));
    assert.equal(receipt.runs[0].runner, runner);
    assert.deepEqual(statuses(sha), ["pending", "success"]);
  };
  return {
    dir, state: config.stateDirectory, revision, treeOf, setMode, failPublishes, send, job, statuses,
    calls, running, release, success, once: () => once(url), spawnOnce,
  };
}

test("queued PR and branch launchers rendezvous on distinct guests in priority order", async t => {
  const h = await poolHarness(t);
  const main = h.revision("barrier");
  const pr = h.revision("barrier");
  await h.send(main);
  await h.send(pr, "opened");
  assert.deepEqual(await h.once(), { code: 0, stderr: "" });
  assert.deepEqual(h.calls().sort(), [`${pr} ${primary}`, `${main} ${secondary}`].sort());
  h.success(pr, primary);
  h.success(main, secondary);
});

test("a PR arriving during main uses the idle guest and its replacement preempts it before main finishes", async t => {
  const h = await poolHarness(t);
  const main = h.revision("hold");
  const old = h.revision("hold");
  const next = h.revision("pass");
  await h.send(main);
  const worker = h.once();
  try {
    await h.running(main);
    await h.send(old, "opened");
    await h.running(old);
    await h.send(next, "synchronize");
    await waitFor("replacement status", () => h.statuses(next).includes("success"));
    assert.deepEqual(h.statuses(main), ["pending"]);
    assert.ok(existsSync(join(h.dir, old + ".stopped")));
    assert.equal(h.job(old).preemptions, 1);
    assert.equal(h.job(old).supersededPublished, true);
    assert.deepEqual(h.statuses(old), ["pending", "error"]);
    assert.deepEqual(h.calls(), [`${main} ${primary}`, `${old} ${secondary}`, `${next} ${secondary}`]);
  } finally {
    h.release(main);
    h.release(old);
    await worker;
  }
  assert.deepEqual(await worker, { code: 0, stderr: "" });
  h.success(main, primary);
  h.success(next, secondary);
});

test("overlapping timer invocations skip leased jobs and busy guests without waiting for release", async t => {
  const h = await poolHarness(t);
  const main = h.revision("hold");
  const first = h.revision("hold");
  const stale = h.revision("pass");
  const queued = h.revision("pass");
  await h.send(main);
  const worker = h.once();
  try {
    await h.running(main);
    assert.deepEqual(await h.once(), { code: 0, stderr: "" });
    assert.deepEqual(h.calls(), [`${main} ${primary}`]);
    await h.send(first, "opened");
    await h.running(first);
    await h.send(stale, "opened", "another-feature");
    await h.send(queued, "synchronize", "another-feature");
    assert.deepEqual(await h.once(), { code: 0, stderr: "" });
    await waitFor("superseded status with no idle guest", () => h.job(stale).supersededPublished);
    assert.deepEqual(h.statuses(stale), ["pending", "error"]);
    assert.deepEqual(h.calls(), [`${main} ${primary}`, `${first} ${secondary}`]);
    assert.equal(h.job(queued).attempts, 0);
    h.release(first);
    await waitFor("queued status", () => h.statuses(queued).includes("success"));
    assert.deepEqual(h.statuses(main), ["pending"]);
  } finally {
    h.release(first);
    h.release(main);
    await worker;
  }
  assert.deepEqual(await worker, { code: 0, stderr: "" });
  h.success(main, primary);
  h.success(first, secondary);
  h.success(queued, secondary);
});

test("legacy same-owner job locks tighten to 0600 while unsafe runner or symlink locks fail closed", async t => {
  const h = await poolHarness(t);
  const legacy = h.revision("pass");
  await h.send(legacy);
  const jobs = join(h.state, "jobs");
  const legacyFile = readdirSync(jobs).find(name => name.endsWith(".json"));
  assert.ok(legacyFile);
  const worker = join(jobs, legacyFile.replace(/\.json$/, ".worker.lock"));
  const queue = join(jobs, legacyFile.replace(/\.json$/, ".queue.lock"));
  chmodSync(worker, 0o644);
  chmodSync(queue, 0o644);
  assert.deepEqual(await h.once(), { code: 0, stderr: "" });
  assert.equal(statSync(worker).mode & 0o077, 0);
  assert.equal(statSync(queue).mode & 0o077, 0);
  h.success(legacy, primary);

  const main = h.revision("pass");
  await h.send(main);
  const runner = join(h.state, "runners", primary + ".lock");
  chmodSync(runner, 0o644);
  const unsafe = await h.once();
  assert.equal(unsafe.code, 1);
  assert.match(unsafe.stderr, /unsafe permissions/);
  assert.equal(h.job(main).attempts, 0);
  unlinkSync(runner);
  symlinkSync(join(h.state, "enrollment.json"), runner);
  const linked = await h.once();
  assert.equal(linked.code, 1);
  assert.match(linked.stderr, /cannot be opened safely/);
  assert.equal(h.job(main).attempts, 0);
});

test("a check that a guest turned away starts on the next idle guest in the same round", async t => {
  const h = await poolHarness(t);
  const alone = h.revision(`busy ${primary}`);
  await h.send(alone, "opened");
  assert.deepEqual(await h.once(), { code: 0, stderr: "" });
  assert.deepEqual(h.calls(), [`${alone} ${primary}`, `${alone} ${secondary}`]);
  assert.equal(h.job(alone).admissionWaits, 1);
  h.success(alone, secondary);

  const main = h.revision("hold");
  const pr = h.revision(`busy ${secondary}`);
  await h.send(main);
  const worker = h.once();
  try {
    await h.running(main);
    await h.send(pr, "opened", "another-feature");
    await waitFor("turned away check", () => h.job(pr).admissionWaits === 1);
    h.release(main);
  } finally {
    h.release(main);
    await worker;
  }
  assert.deepEqual(await worker, { code: 0, stderr: "" });
  assert.deepEqual(h.calls().slice(2, 4), [`${main} ${primary}`, `${pr} ${secondary}`]);
  h.success(main, primary);
  h.success(pr, primary);
});

test("a lone check stays pending after both guests turn it away even if the first cooldown expired", async t => {
  const h = await poolHarness(t);
  const sha = h.revision("busy-both");
  await h.send(sha);
  assert.deepEqual(await h.once(), { code: 0, stderr: "" });
  assert.deepEqual(h.calls(), [`${sha} ${primary}`, `${sha} ${secondary}`]);
  const pending = h.job(sha);
  assert.equal(pending.attempts, 2);
  assert.equal(pending.admissionWaits, 2);
  assert.equal(pending.result, undefined);
  assert.deepEqual(h.statuses(sha), ["pending"]);

  assert.deepEqual(await h.once(), { code: 0, stderr: "" });
  h.success(sha, primary);
});

test("two busy checks stay pending after both guests turn each of them away", async t => {
  const h = await poolHarness(t);
  const first = h.revision("busy-slow");
  const second = h.revision("busy-slow");
  await h.send(first, "opened", "feature-1");
  await h.send(second, "opened", "feature-2");
  assert.deepEqual(await h.once(), { code: 0, stderr: "" });
  for (const sha of [first, second]) {
    const calls = h.calls().filter(line => line.startsWith(`${sha} `));
    assert.deepEqual(calls.sort(), [`${sha} ${primary}`, `${sha} ${secondary}`].sort());
    const pending = h.job(sha);
    assert.equal(pending.attempts, 2);
    assert.equal(pending.admissionWaits, 2);
    assert.equal(pending.result, undefined);
    assert.deepEqual(h.statuses(sha), ["pending"]);
    h.setMode(sha, "pass");
  }
  assert.deepEqual(await h.once(), { code: 0, stderr: "" });
  assert.ok(h.statuses(first).includes("success"));
  assert.ok(h.statuses(second).includes("success"));
});

async function closeHeadDuringDispatch(job: string, heads: string, restored: string) {
  await promisify(execFile)("python3", ["-c", `
import fcntl, os, sys, time
from pathlib import Path

job, heads, restored = map(Path, sys.argv[1:])
closed = heads.with_suffix(".closed")
with job.with_suffix(".queue.lock").open("r+") as queue, job.with_suffix(".worker.lock").open() as worker:
    fcntl.flock(queue, fcntl.LOCK_EX)
    os.link(heads, closed)
    os.replace(restored, heads)
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        try:
            fcntl.flock(worker, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except BlockingIOError:
            break
        fcntl.flock(worker, fcntl.LOCK_UN)
        time.sleep(0.02)
    else:
        raise SystemExit("The worker never tried to recover the restored head")
    os.link(heads, restored)
    os.replace(closed, heads)
    fcntl.flock(queue, fcntl.LOCK_UN)
    fcntl.flock(worker, fcntl.LOCK_SH)
`, job, heads, restored], { timeout: 10000 });
}

test("a superseded capacity error skips receipt scans until its head returns", async t => {
  const { configure, args } = enrollment(t);
  configure();
  await promisify(execFile)("python3", ["-c", `
import runpy, sys
from pathlib import Path

controller = runpy.run_path(sys.argv[1])
config = controller["load_config"](Path(sys.argv[3]))
state = controller["state_dir"](config)
event = dict(event="push", ref=config["refs"][0], sha="a" * 40, receivedAt=1, receivedAtNs=1000000000)
job = dict(event, configDigest=controller["config_digest"](config), result="error", publishedResult="error",
           error="RevisionError: cloud launcher returned no receipt")
controller["atomic_json"](state / "jobs" / "error.json", job)
calls = []
def recoverable(path, record, config):
    calls.append(record["sha"])
    return False

for at, sha in enumerate(["b" * 40, event["sha"]], 2):
    controller["update_heads_for_event"](config, state, dict(event, sha=sha, receivedAt=at, receivedAtNs=at * 1000000000))
    assert controller["run_pending"](config, state, "", is_capacity_wait_recoverable=recoverable) == 0
    assert calls == ([] if at == 2 else [sha]), calls
`, ...args]);
});

test("a worker recovers a capacity error when the head returns after supersession before and during dispatch", async t => {
  const h = await poolHarness(t);
  const pr = h.revision("busy-with-receipt");
  await h.send(pr, "opened");
  assert.deepEqual(await h.once(), { code: 0, stderr: "" });
  assert.equal(h.job(pr).error, "RevisionError: cloud launcher returned no receipt");
  unlinkSync(join(h.dir, "fixture-workspace", "cloud-check", "receipts", `${pr}.${primary}.json`));
  h.setMode(pr, "pass");
  const jobs = join(h.state, "jobs");
  const prFile = readdirSync(jobs).find(name => name.endsWith(".json"));
  assert.ok(prFile);

  const main = h.revision("hold");
  await h.send(main);
  const heads = join(h.state, "heads.json");
  const restored = join(h.state, "restored.json");
  writeFileSync(restored, readFileSync(heads), { mode: 0o600 });
  await h.send(pr, "closed");
  const worker = h.once();
  try {
    await h.running(main);
    await closeHeadDuringDispatch(join(jobs, prFile), heads, restored);
    assert.deepEqual(h.statuses(pr), ["pending", "error"]);
    assert.equal(h.job(pr).attempts, 1);
    assert.equal(h.job(pr).admissionWaits, 0);
    renameSync(restored, heads);
    await waitFor("recovery after the head returned", () => h.statuses(pr).includes("success"));
    assert.deepEqual(h.statuses(main), ["pending"]);
  } finally {
    h.release(main);
    await worker;
  }
  assert.deepEqual(await worker, { code: 0, stderr: "" });
  assert.deepEqual(h.calls(), [`${pr} ${primary}`, `${main} ${primary}`, `${pr} ${secondary}`]);
  assert.deepEqual(h.statuses(pr), ["pending", "error", "pending", "success"]);
  assert.equal(h.job(pr).terminalEvidence.result, "error");
  assert.equal(h.job(pr).publishedResult, "success");
  h.success(main, primary);
});

test("a guest that turned a check away gets it again after a pause while the other guest works", async t => {
  const h = await poolHarness(t);
  const main = h.revision("hold");
  const pr = h.revision("busy-once");
  await h.send(main);
  const worker = h.once();
  try {
    await h.running(main);
    await h.send(pr, "opened");
    await waitFor("second offer", () => h.statuses(pr).includes("success"));
    assert.deepEqual(h.statuses(main), ["pending"]);
  } finally {
    h.release(main);
    await worker;
  }
  assert.deepEqual(await worker, { code: 0, stderr: "" });
  assert.deepEqual(h.calls(), [`${main} ${primary}`, `${pr} ${secondary}`, `${pr} ${secondary}`]);
  const retried = h.job(pr);
  assert.ok(retried.startedAt - retried.lastAdmissionWaitAt >= 5, "the guest got the check again without a pause");
  h.success(pr, secondary);
});

test("a secondary guest capacity wait retries on the primary and a different guest's receipt never passes", async t => {
  const h = await poolHarness(t);
  const main = h.revision("barrier-busy");
  const pr = h.revision("barrier-wrong");
  await h.send(main);
  await h.send(pr, "opened");
  assert.deepEqual(await h.once(), { code: 0, stderr: "" });
  assert.equal(h.job(pr).runner, primary);
  assert.match(h.job(pr).error, /receipt does not identify the enrolled guest/);
  assert.deepEqual(h.statuses(pr), ["pending", "error"]);
  assert.deepEqual([...new Set(h.calls())].sort(), [`${pr} ${primary}`, `${main} ${secondary}`, `${main} ${primary}`].sort());
  assert.ok(h.job(main).admissionWaits >= 1);
  assert.equal(h.job(main).attempts, h.job(main).admissionWaits + 1);
  h.success(main, primary);
});

test("seeded two-guest pool simulation preserves head invariants across supersessions, capacity waits, publish faults, and killed workers", async t => {
  for (const seed of [17, 42, 99]) {
    let rng = seed;
    const nextInt = (limit: number) => {
      rng = (rng * 1664525 + 1013904223) >>> 0;
      return rng % limit;
    };
    const h = await poolHarness(t);
    let mainTip: string | undefined;
    const openPrs = new Map<string, string>();
    const superseded = new Set<string>();
    const busyShas = new Set<string>();
    const refs = ["pr-alpha", "pr-beta", "pr-gamma"];
    let reused = 0;

    for (let step = 0; step < 10; step += 1) {
      const op = nextInt(5);
      if (op === 0 || (!mainTip && openPrs.size === 0)) {
        const mode = nextInt(3) === 0 ? "busy" : "pass";
        const merged = nextInt(2) === 0 ? [...openPrs.values()][nextInt(Math.max(1, openPrs.size))] : undefined;
        const sha = h.revision(mode, merged);
        if (mode === "busy") busyShas.add(sha);
        if (mainTip) superseded.add(mainTip);
        mainTip = sha;
        await h.send(sha);
      } else if (op === 1 || op === 2) {
        const ref = refs[nextInt(refs.length)];
        const prev = openPrs.get(ref);
        const mode = nextInt(3) === 0 ? "busy" : "pass";
        const sha = h.revision(mode);
        if (mode === "busy") busyShas.add(sha);
        if (prev) superseded.add(prev);
        openPrs.set(ref, sha);
        await h.send(sha, prev ? "synchronize" : "opened", ref);
      } else if (op === 3 && openPrs.size > 0) {
        const entries = [...openPrs.entries()];
        const [ref, sha] = entries[nextInt(entries.length)];
        openPrs.delete(ref);
        superseded.add(sha);
        await h.send(sha, "closed", ref);
      } else {
        if (nextInt(3) === 0) h.failPublishes(1);
        if (nextInt(4) === 0) {
          const crashSha = h.revision("hold");
          const prev = openPrs.get("pr-crash");
          if (prev) superseded.add(prev);
          openPrs.set("pr-crash", crashSha);
          await h.send(crashSha, prev ? "synchronize" : "opened", "pr-crash");
          const proc = h.spawnOnce();
          await h.running(crashSha);
          proc.kill("SIGKILL");
          await new Promise<void>(resolve => proc.once("exit", () => resolve()));
          h.setMode(crashSha, "pass");
          h.release(crashSha);
        } else {
          await h.once();
        }
      }
    }

    for (const sha of busyShas) h.setMode(sha, "pass");
    h.failPublishes(0);
    for (let drain = 0; drain < 4; drain += 1) {
      const res = await h.once();
      assert.equal(res.code, 0, `seed ${seed} drain ${drain}: ${res.stderr}`);
    }

    const source = h.revision("pass");
    const merge = h.revision("busy", source);
    openPrs.set("pr-merge", source);
    await h.send(source, "opened", "pr-merge");
    assert.equal((await h.once()).code, 0);
    if (mainTip) superseded.add(mainTip);
    mainTip = merge;
    await h.send(merge);
    assert.equal((await h.once()).code, 0);
    assert.equal(h.job(merge).reusedFrom, source, `seed ${seed} merge of verified files ran again`);

    const activeHeads = new Set<string>([
      ...(mainTip ? [mainTip] : []),
      ...openPrs.values(),
    ]);
    const launched = new Set(h.calls().map(line => line.split(" ")[0]));
    for (const sha of new Set([...activeHeads, ...superseded])) {
      const record = h.job(sha);
      if (record?.result !== "success") continue;
      if (record.reusedFrom === undefined) {
        assert.ok(launched.has(sha), `seed ${seed} ${sha} passed without a launcher run`);
        continue;
      }
      reused += 1;
      const origin = h.job(record.reusedFrom);
      assert.equal(h.treeOf(sha), h.treeOf(origin.sha), `seed ${seed} ${sha} reused a pass of other files`);
      assert.equal(origin.result, "success", `seed ${seed} ${sha} reused an unfinished job`);
      assert.equal(origin.reusedFrom, undefined, `seed ${seed} ${sha} reused a reused pass`);
      assert.equal(record.receiptSha256, origin.receiptSha256, `seed ${seed} ${sha} names another receipt`);
      assert.ok(launched.has(origin.sha), `seed ${seed} source ${origin.sha} never ran`);
    }
    assert.ok(reused > 0, `seed ${seed} never reused a pass`);
    for (const sha of activeHeads) {
      const record = h.job(sha);
      assert.ok(record, `seed ${seed} missing job for active head ${sha}`);
      assert.ok(runners.includes(record.runner), `seed ${seed} invalid runner ${record.runner}`);
      assert.equal(record.result, "success", `seed ${seed} active head ${sha} failed: ${record.error}`);
      assert.equal(record.publishedResult, "success", `seed ${seed} active head ${sha} unpublished`);
      assert.equal(h.statuses(sha).at(-1), "success", `seed ${seed} final status for ${sha}`);
    }
    for (const sha of superseded) {
      if (activeHeads.has(sha)) continue;
      const record = h.job(sha);
      if (!record) continue;
      if (record.result === "success") {
        assert.ok(runners.includes(record.runner));
      } else {
        assert.equal(record.superseded, true, `seed ${seed} unverified superseded head ${sha}`);
        if (record.pendingPublished) {
          assert.equal(record.supersededPublished, true, `seed ${seed} superseded status unpublished for ${sha}`);
          assert.equal(h.statuses(sha).at(-1), "error", `seed ${seed} superseded final status for ${sha}`);
        }
      }
    }
  }
});
