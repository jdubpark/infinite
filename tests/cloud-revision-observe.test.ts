import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const exec = promisify(execFile);
const observer = fileURLToPath(new URL("../scripts/cloud-revision/observe.py", import.meta.url));
const controller = fileURLToPath(new URL("../scripts/cloud-revision.py", import.meta.url));

test("outbound reconciliation recovers current trusted heads after an outage and deduplicates subsequent scans", async t => {
  const root = await mkdtemp(join(tmpdir(), "observe-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, "queue");
  const config = join(root, "config.json");
  const secret = join(root, "webhook");
  const launcher = join(root, "trusted-launcher");
  await writeFile(launcher, "#!/bin/sh\nexit 99\n", { mode: 0o700 });
  const profile = '{"test":true}';
  await mkdir(join(root, "cloud-check"));
  await writeFile(join(root, "cloud-check/linux-runner.json"), profile);
  await writeFile(secret, "fixture-webhook", { mode: 0o600 });
  const repo = "example/project";
  const branch = "release/current";
  const ref = "refs/heads/" + branch;
  const enrolled = { repository: repo, origin: "https://example.invalid/project.git", refs: [ref],
    workspace: "sample", runner: "guest", mode: "command", command: ["make", "test"], context: "cloud/check",
    launcher, profileSha256: createHash("sha256").update(profile).digest("hex"), stateDirectory: state, snapshotRoot: root,
    webhookSecretFile: secret, githubTokenFile: join(root, "missing-token") };
  await writeFile(config, JSON.stringify(enrolled), { mode: 0o600 });

  const makePull = (source: string, target: string, sha: string) => ({
    base: { ref: target, repo: { full_name: repo } },
    head: { sha, ref: "topic", repo: { full_name: source } },
  });
  let online = false;
  let tip = "a".repeat(40);
  const openHead = "b".repeat(40);
  const excluded = makePull("external/fork", branch, "d".repeat(40));
  const server = createServer((req, res) => {
    if (!online) { res.writeHead(503).end(); return; }
    const url = new URL(req.url!, "http://127.0.0.1");
    if (url.pathname.endsWith("/branches/release%2Fcurrent")) {
      res.end(JSON.stringify({ name: branch, commit: { sha: tip } }));
    } else if (url.pathname.endsWith("/pulls") && url.searchParams.get("state") === "open") {
      const page = url.searchParams.get("page");
      res.end(JSON.stringify(page === "1" ? Array(100).fill(excluded) : [
        makePull(repo, branch, openHead), makePull(repo, "elsewhere", "e".repeat(40)),
        { ...excluded, head: { ...excluded.head, repo: null } },
      ]));
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const api = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const scan = () => exec("python3", [observer, "--config", config, "--api", api]);
  const jobs = async () => Promise.all((await readdir(join(state, "jobs"))).filter(name => name.endsWith(".json"))
    .map(async name => JSON.parse(await readFile(join(state, "jobs", name), "utf8"))));

  await assert.rejects(scan(), /503/);
  online = true;
  await scan();
  await scan();
  assert.deepEqual((await jobs()).map(job => [job.sha, job.deliveries.length]).sort(), [[tip, 1], [openHead, 1]]);
  tip = "c".repeat(40);
  await scan();
  assert.deepEqual((await jobs()).map(job => job.sha).sort(), ["a".repeat(40), openHead, tip]);
});

test("observer updates heads.json, skips superseded and legacy revisions on --once, and preserves mid-scan webhooks", async t => {
  const root = await mkdtemp(join(tmpdir(), "observe-heads-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  const origin = join(root, "origin.git");
  await mkdir(source);
  execFileSync("git", ["init", "-q", "--template=", source]);
  const git = (...args: string[]) => execFileSync("git", ["-C", source, ...args], { encoding: "utf8" }).trim();
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  await writeFile(join(source, "README.md"), "seed\n");
  git("add", ".");
  git("commit", "-qm", "seed");
  execFileSync("git", ["clone", "--bare", "-q", source, origin]);
  git("remote", "add", "origin", origin);
  git("push", "-q", "origin", "HEAD:refs/heads/main");

  let commitSeq = 0;
  async function commitOn(refName: string, label: string): Promise<string> {
    commitSeq += 1;
    git("checkout", "-q", "-B", refName);
    await writeFile(join(source, `${label}-${commitSeq}.txt`), `${label}-${commitSeq}\n`);
    git("add", ".");
    git("commit", "-qm", `${label}-${commitSeq}`);
    const sha = git("rev-parse", "HEAD");
    git("push", "-q", "-f", "origin", `HEAD:refs/heads/${refName}`);
    return sha;
  }

  const oldTip = await commitOn("main", "old-tip");
  const newTip = await commitOn("main", "new-tip");
  const openPrHead = await commitOn("open-topic", "open-pr");
  const closedPrHead = await commitOn("closed-topic", "closed-pr");
  const legacyPrHead = await commitOn("legacy-topic", "legacy-pr");
  const midScanBranchHead = await commitOn("main", "mid-scan-main");
  const midScanPrHead = await commitOn("mid-scan-pr", "mid-scan-pr");
  const midClosePrHead = await commitOn("mid-close-pr", "mid-close-pr");
  const unseenMidClosePrHead = await commitOn("unseen-mid-close", "unseen-mid-close");

  const state = join(root, "queue");
  const config = join(root, "config.json");
  const secret = join(root, "webhook");
  const token = join(root, "token");
  const launcherCalls = join(root, "launcher-calls");
  const installed = join(root, "installed");
  const launcher = join(installed, "scripts", "cloud-check.py");
  const profile = await readFile(new URL("../scripts/cloud-check/linux-runner.json", import.meta.url));
  const profileValue = JSON.parse(profile.toString());
  await mkdir(join(installed, "scripts/cloud-check"), { recursive: true });
  await writeFile(join(installed, "scripts/cloud-check/linux-runner.json"), profile);
  await writeFile(secret, "fixture-webhook", { mode: 0o600 });
  await writeFile(token, "fixture-token\n", { mode: 0o600 });
  const command = ["npm", "run", "check"];
  const projectHash = createHash("sha256").update(origin).digest("hex");
  const launcherSource = `#!/usr/bin/env python3
import hashlib, json, os, subprocess
from pathlib import Path
head = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
with open(${JSON.stringify(launcherCalls)}, "a", encoding="utf-8") as calls:
    calls.write(head + "\\n")
root = Path(os.environ["XDG_STATE_HOME"]) / "sample" / "cloud-check" / "receipts"
for directory in (root.parent.parent, root.parent, root):
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    directory.chmod(0o700)
envelope = "env-" + head
guest = {"base": head, "snapshot": "snap", "envelope": envelope, "exit": 0, "mode": "npm", "node": "22.23.1", "npm": "10.9.8", "lock": "b" * 64, "commandSha256": hashlib.sha256(json.dumps(${JSON.stringify(command)}, separators=(",", ":"), ensure_ascii=True).encode("ascii")).hexdigest(), "profile": ${JSON.stringify(profileValue)}, "machine": "m", "engine": "e"}
receipt = {"version": 1, "workspace": "sample", "project": ${JSON.stringify(projectHash)}, "base": head, "archive": "arch", "envelope": envelope, "requiredTip": None, "current": True, "worktreeChanges": 0, "comparison": None, "runs": [{"runner": "guest", "exit": 0, "receipt": guest}], "exit": 0}
path = root / (head + ".json")
path.write_text(json.dumps(receipt), encoding="utf-8")
path.chmod(0o600)
print("RECEIPT " + str(path), flush=True)
raise SystemExit(0)
`;
  await writeFile(launcher, launcherSource, { mode: 0o700 });
  const repo = "example/project";
  const enrolled = {
    repository: repo,
    origin,
    refs: ["refs/heads/main"],
    workspace: "sample",
    runner: "guest",
    mode: "npm",
    command,
    context: "cloud/check",
    launcher,
    profileSha256: createHash("sha256").update(JSON.stringify(profileValue, Object.keys(profileValue).sort())).digest("hex"),
    stateDirectory: state,
    snapshotRoot: root,
    webhookSecretFile: secret,
    githubTokenFile: token,
  };
  await writeFile(config, JSON.stringify(enrolled), { mode: 0o600 });

  const makePull = (headRef: string, sha: string) => ({
    base: { ref: "main", repo: { full_name: repo } },
    head: { sha, ref: headRef, repo: { full_name: repo, fork: false } },
  });
  let currentTip = oldTip;
  let currentPulls = [makePull("open-topic", openPrHead), makePull("closed-topic", closedPrHead)];
  let onPullsRequest: (() => Promise<void>) | null = null;
  const published: Array<{ sha: string; state: string; description: string }> = [];

  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    if (req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const match = url.pathname.match(/^\/repos\/example\/project\/statuses\/([0-9a-f]+)$/);
      if (!match) { res.writeHead(404).end(); return; }
      const record = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      published.push({ sha: match[1]!, state: record.state, description: record.description });
      res.writeHead(201, { "content-type": "application/json" }).end("{}");
      return;
    }
    if (url.pathname.endsWith("/branches/main")) {
      res.end(JSON.stringify({ name: "main", commit: { sha: currentTip } }));
    } else if (url.pathname.endsWith("/pulls") && url.searchParams.get("state") === "open") {
      if (onPullsRequest) {
        const hook = onPullsRequest;
        onPullsRequest = null;
        await hook();
      }
      res.end(JSON.stringify(currentPulls));
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const api = "http://127.0.0.1:" + (server.address() as AddressInfo).port;

  const probeServer = createServer();
  await new Promise<void>(resolve => probeServer.listen(0, "127.0.0.1", resolve));
  const ingressPort = (probeServer.address() as AddressInfo).port;
  await new Promise<void>(resolve => probeServer.close(() => resolve()));

  const xdgState = join(root, "xdg-state");
  const localBypass = "127.0.0.1,localhost,::1";
  const env = { ...globalThis.process.env, XDG_STATE_HOME: xdgState, NO_PROXY: localBypass, no_proxy: localBypass };
  const serverProc = spawn("python3", [controller, "--config", config, "--serve", "--port", String(ingressPort), "--api", api], { env });
  let startupError = "";
  serverProc.stderr?.on("data", chunk => { startupError += chunk.toString(); });
  t.after(async () => {
    if (serverProc.exitCode === null && serverProc.signalCode === null) {
      const exited = new Promise<void>(resolve => serverProc.once("exit", () => resolve()));
      serverProc.kill("SIGTERM");
      await exited;
    }
  });
  let ready = false;
  for (let attempt = 0; attempt < 250; attempt++) {
    try {
      await fetch(`http://127.0.0.1:${ingressPort}/health`);
      ready = true;
      break;
    } catch {
      await delay(20);
    }
  }
  assert.equal(ready, true, startupError);

  const scan = () => exec("python3", [observer, "--config", config, "--api", api], { env });
  const runOnce = () => new Promise<{ status: number | string; stdout: string; stderr: string }>(resolve => {
    execFile("python3", [controller, "--config", config, "--once", "--api", api], { encoding: "utf8", env }, (error, stdout, stderr) => {
      resolve({ status: error ? (error.code ?? 1) : 0, stdout, stderr });
    });
  });
  const readHeads = async () => JSON.parse(await readFile(join(state, "heads.json"), "utf8"));
  const jobForSha = async (sha: string) => {
    const names = (await readdir(join(state, "jobs"))).filter(name => name.endsWith(".json"));
    for (const name of names) {
      const parsed = JSON.parse(await readFile(join(state, "jobs", name), "utf8"));
      if (parsed.sha === sha) return parsed;
    }
    return undefined;
  };
  const deliverWebhook = async (event: string, delivery: string, payload: object) => {
    const data = Buffer.from(JSON.stringify(payload));
    const sig = `sha256=${createHmac("sha256", "fixture-webhook").update(data).digest("hex")}`;
    return fetch(`http://127.0.0.1:${ingressPort}/github-webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": event,
        "x-github-delivery": delivery,
        "x-hub-signature-256": sig,
      },
      body: data,
    });
  };

  await scan();
  const headsAfterScan1 = await readHeads();
  assert.equal((await stat(join(state, "heads.json"))).mode & 0o777, 0o600);
  assert.equal(headsAfterScan1.branches["refs/heads/main"].sha, oldTip);
  assert.equal(headsAfterScan1.pulls["refs/heads/main\u0000open-topic"].sha, openPrHead);
  assert.equal(headsAfterScan1.pulls["refs/heads/main\u0000closed-topic"].sha, closedPrHead);
  assert.equal(typeof headsAfterScan1.observedStartedAt, "number");

  const legacyDigest = createHash("sha256").update(headsAfterScan1.configDigest + legacyPrHead).digest("hex");
  const legacyTimestamp = Math.floor(Date.now() / 1000) - 60;
  await writeFile(join(state, "jobs", `${legacyDigest}.json`), JSON.stringify({
    event: "pull_request",
    ref: "refs/heads/main",
    sha: legacyPrHead,
    receivedAt: legacyTimestamp,
    delivery: "legacy-delivery-without-headref",
    configDigest: headsAfterScan1.configDigest,
    attempts: 0,
    admissionWaits: 0,
    pendingPublished: true,
    deliveries: [{ delivery: "legacy-delivery-without-headref", event: "pull_request", ref: "refs/heads/main", sha: legacyPrHead, receivedAt: legacyTimestamp }],
  }), { mode: 0o600 });

  currentTip = newTip;
  currentPulls = [makePull("open-topic", openPrHead)];
  await scan();
  const headsAfterScan2 = await readHeads();
  assert.equal(headsAfterScan2.branches["refs/heads/main"].sha, newTip);
  assert.equal(headsAfterScan2.pulls["refs/heads/main\u0000open-topic"].sha, openPrHead);
  assert.equal(headsAfterScan2.pulls["refs/heads/main\u0000closed-topic"], undefined);
  assert.equal(typeof headsAfterScan2.closedPulls["refs/heads/main\u0000closed-topic"]?.closedAt, "number");
  assert.equal(typeof headsAfterScan2.closedPulls["refs/heads/main\u0000closed-topic"]?.closedAtNs, "number");

  const firstOnce = await runOnce();
  assert.equal(firstOnce.status, 0, firstOnce.stderr);
  const firstRan = (await readFile(launcherCalls, "utf8")).trim().split("\n").filter(Boolean);
  assert.deepEqual(firstRan.sort(), [newTip, openPrHead].sort());
  for (const stale of [oldTip, closedPrHead, legacyPrHead]) {
    const job = await jobForSha(stale);
    assert.equal(job.superseded, true);
    assert.equal(job.supersededPublished, true);
    assert.equal(job.attempts, 0);
    assert.equal(published.some(row => row.sha === stale && row.state === "error" && row.description === "Cloud verification superseded by newer revision"), true);
    assert.equal(published.some(row => row.sha === stale && row.state === "success"), false);
  }

  assert.equal((await deliverWebhook("pull_request", "open-mid-close", {
    action: "opened",
    repository: { full_name: repo },
    pull_request: makePull("mid-close-pr", midClosePrHead),
  })).status, 202);
  currentPulls = [
    makePull("open-topic", openPrHead),
    makePull("mid-close-pr", midClosePrHead),
    makePull("unseen-mid-close", unseenMidClosePrHead),
  ];
  onPullsRequest = async () => {
    const pushRes = await deliverWebhook("push", "mid-scan-push", {
      repository: { full_name: repo },
      ref: "refs/heads/main",
      after: midScanBranchHead,
    });
    assert.equal(pushRes.status, 202);
    const prRes = await deliverWebhook("pull_request", "mid-scan-pr-open", {
      action: "opened",
      repository: { full_name: repo },
      pull_request: makePull("mid-scan-pr", midScanPrHead),
    });
    assert.equal(prRes.status, 202);
    const closeRes = await deliverWebhook("pull_request", "mid-scan-pr-close", {
      action: "closed",
      repository: { full_name: repo },
      pull_request: makePull("mid-close-pr", midClosePrHead),
    });
    assert.equal(closeRes.status, 202);
    const unseenCloseRes = await deliverWebhook("pull_request", "mid-scan-unseen-close", {
      action: "closed",
      repository: { full_name: repo },
      pull_request: makePull("unseen-mid-close", unseenMidClosePrHead),
    });
    assert.equal(unseenCloseRes.status, 202);
  };
  await scan();
  const headsAfterScan3 = await readHeads();
  assert.equal(headsAfterScan3.branches["refs/heads/main"].sha, midScanBranchHead);
  assert.equal(headsAfterScan3.pulls["refs/heads/main\u0000mid-scan-pr"].sha, midScanPrHead);
  assert.equal(headsAfterScan3.pulls["refs/heads/main\u0000open-topic"].sha, openPrHead);
  assert.equal(headsAfterScan3.pulls["refs/heads/main\u0000mid-close-pr"], undefined);
  assert.equal(typeof headsAfterScan3.closedPulls["refs/heads/main\u0000mid-close-pr"]?.closedAtNs, "number");
  assert.equal(headsAfterScan3.pulls["refs/heads/main\u0000unseen-mid-close"], undefined);
  assert.equal(await jobForSha(unseenMidClosePrHead), undefined);

  currentPulls = [makePull("open-topic", openPrHead)];
  onPullsRequest = async () => {
    assert.equal((await deliverWebhook("pull_request", "confirm-pr", {
      action: "synchronize",
      repository: { full_name: repo },
      pull_request: makePull("mid-scan-pr", midScanPrHead),
    })).status, 202);
    assert.equal((await deliverWebhook("push", "confirm-tip", {
      repository: { full_name: repo },
      ref: "refs/heads/main",
      after: midScanBranchHead,
    })).status, 202);
  };
  await scan();
  const confirmed = await readHeads();
  assert.deepEqual([
    confirmed.branches["refs/heads/main"].sha,
    confirmed.pulls["refs/heads/main\u0000mid-scan-pr"]?.sha,
  ], [midScanBranchHead, midScanPrHead], "an older scan superseded a confirmed head");

  const secondOnce = await runOnce();
  assert.equal(secondOnce.status, 0, secondOnce.stderr);
  const allRan = (await readFile(launcherCalls, "utf8")).trim().split("\n").filter(Boolean);
  assert.deepEqual(allRan.slice(firstRan.length), [midScanPrHead, midScanBranchHead],
    "a push of the same branch SHA must keep an up-to-date PR ahead of the branch");
  assert.equal((await jobForSha(midScanBranchHead)).result, "success");
  assert.equal((await jobForSha(midScanPrHead)).result, "success");
  const skippedMidClose = await jobForSha(midClosePrHead);
  assert.equal(skippedMidClose.superseded, true);
  assert.equal(skippedMidClose.supersededPublished, true);
  assert.equal(skippedMidClose.attempts, 0);
  assert.equal(published.some(row => row.sha === midClosePrHead && row.state === "error" && row.description === "Cloud verification superseded by newer revision"), true);
  assert.equal(published.some(row => row.sha === midClosePrHead && row.state === "success"), false);

  const symlinkTarget = join(root, "external-heads.json");
  await writeFile(symlinkTarget, "{}", { mode: 0o600 });
  await rm(join(state, "heads.json"));
  await symlink(symlinkTarget, join(state, "heads.json"));
  const refusesSymlink = await runOnce();
  assert.equal(refusesSymlink.status, 2);
  assert.match(refusesSymlink.stderr, /heads state cannot be a symlink/);
});
