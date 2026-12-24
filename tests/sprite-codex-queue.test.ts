import assert from "node:assert/strict";
import children from "node:child_process";
import { createHash } from "node:crypto";
import fs, { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import files from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { initialAttention } from "@infinite/attention";
import { WorkerScreenActivity } from "../packages/host/src/worker-screen-activity.js";
import { CodexReviewer, startCodexReviewer, type CodexReviewerConfig } from "../packages/host/src/sprites/codex-runtime.js";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const directory = "/usr/local/libexec/infinite";

function install(t: TestContext, observe?: (child: ReturnType<typeof children.spawn>) => void,
  wrapper = directory + "/codex-reviewer") {
  const root = mkdtempSync(join(tmpdir(), "review-queue-"));
  const login = join(root, "login"), cli = join(root, "agent"), script = join(root, "wrapper");
  const binary = "/opt/infinite-codex-reviewer/bin/codex";
  const shipped = join(root, "installed");
  copyFileSync(resolve("deploy/ubuntu/codex-reviewer.sh"), shipped);
  const source = `#!/bin/sh\nexec '${process.execPath}' '${resolve("tests/fixtures/isolated-codex.mjs")}' reviewer\n`;
  mkdirSync(login, { mode: 0o700 });
  writeFileSync(join(login, "auth.json"), "{}", { mode: 0o600 });
  writeFileSync(cli, source, { mode: 0o755 });
  writeFileSync(script, readFileSync(shipped, "utf8").replace("/var/lib/infinite-codex-reviewer", root)
    .replace("= infinite-codex-reviewer ]", '= "' + userInfo().username + '" ]')
    .replace("seconds=15", "seconds=0.1")
    .replace(binary, cli), { mode: 0o755 });
  const { spawn } = children, { createReadStream } = fs, { lstat } = files;
  const workers = new Set<ReturnType<typeof spawn>>();
  const blocked: string[] = [];
  t.mock.method(files, "lstat", async (path: string) => {
    if (!wrapper.startsWith(directory + "/") && (path === directory || path.startsWith(directory + "/"))) {
      blocked.push(path);
      throw Object.assign(new Error("Hidden launcher directory"), { code: "EACCES" });
    }
    const file = [wrapper, binary, "/usr/bin/sudo"].includes(path);
    return Object.assign(await lstat(file ? cli : root), { uid: 0 });
  });
  t.mock.method(fs, "createReadStream", (path: string) => createReadStream(path === wrapper ? shipped : cli));
  t.mock.method(children, "spawn", (command: string, args: string[]) => {
    assert.equal(command, "/usr/bin/sudo");
    assert.deepEqual(args, ["-n", "-H", "-u", "infinite-codex-reviewer", "--", wrapper]);
    const child = spawn(script, [], { cwd: "/", env: { PATH: "/usr/bin:/bin" } });
    observe?.(child);
    workers.add(child);
    child.on("close", () => workers.delete(child));
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    for (const child of workers) child.kill();
    rmSync(root, { recursive: true, force: true });
  });
  const config = { binarySha256: sha(source), accountSha256: sha(JSON.stringify(["user", null, "plus"])) };
  return { config, cli, login, shipped, blocked };
}

test("the standalone Codex wrapper works with the default directory hidden and never falls back after tampering", {
  skip: process.platform !== "linux", timeout: 15_000,
}, async t => {
  const { config, shipped, blocked } = install(t, undefined, "/usr/local/libexec/infinite-codex-reviewer");
  const settings: CodexReviewerConfig = { ...config, wrapper: "standalone" };
  const reviewer = new CodexReviewer(settings);
  t.after(() => reviewer.close());
  await reviewer.start();
  assert.deepEqual(blocked, []);
  assert.ok(reviewer.ready());
  delete settings.wrapper;
  assert.equal(reviewer.ready(), false);
  settings.wrapper = "standalone";
  writeFileSync(shipped, "#!/bin/sh\nexit 1\n");
  await assert.rejects(startCodexReviewer(settings, new AbortController().signal, "probe"), /installation changed/);
  assert.deepEqual(blocked, []);
});

test("a warm Codex probe survives an occupied login past five minutes and a cold probe stays unavailable", {
  skip: process.platform !== "linux", timeout: 30_000,
}, async t => {
  const { config, cli } = install(t);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const warm = new CodexReviewer(config), cold = new CodexReviewer(config);
  t.after(() => { warm.close(); cold.close(); });
  await warm.start();
  assert.ok(warm.ready());
  const active = await startCodexReviewer(config, new AbortController().signal, () => {});
  t.after(active.close);
  now = 240_000;
  await Promise.all([warm.start(), cold.start()]);
  now = 301_000;
  assert.equal(warm.ready(), true, "the occupied login must remain eligible");
  assert.equal(cold.ready(), false);
  writeFileSync(cli, "#!/bin/sh\nexit 75\n");
  await warm.start();
  assert.equal(warm.ready(), false, "a changed installation must invalidate readiness even while busy");
});

test("a waiting Codex worker can cancel and the next worker verifies a fresh thread after release", {
  skip: process.platform !== "linux", timeout: 30_000,
}, async t => {
  const { config } = install(t);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const first = await startCodexReviewer(config, new AbortController().signal, () => {});
  t.after(first.close);
  const queue = (progress: (text: string) => void = () => {}) => {
    const stop = new AbortController();
    t.after(() => stop.abort());
    let signal!: () => void;
    const waiting = new Promise<void>(resolve => { signal = resolve; });
    const thread = startCodexReviewer(config, stop.signal, text => { progress(text); signal(); });
    return { stop, thread, waiting: Promise.race([waiting, thread.then(() => assert.fail("login was still locked"))]) };
  };
  const cancelled = queue();
  await cancelled.waiting;
  cancelled.stop.abort();
  await assert.rejects(cancelled.thread);
  const timed = queue();
  await timed.waiting;
  now += 31 * 60_000;
  await assert.rejects(timed.thread, /unavailable/);
  const screen = new WorkerScreenActivity(10_000, now);
  let attention = initialAttention(new Date(now).toISOString(), true);
  let notify!: () => void;
  const renewed = new Promise<void>(resolve => { notify = resolve; });
  const lines: string[] = [];
  const next = queue(text => {
    lines.push(text);
    screen.noteRenderedOutput(lines, "codex", now);
    attention = screen.evaluate(attention, lines, "codex", false, now).attention;
    if (lines.length > 1) notify();
  });
  await next.waiting;
  now += 180_000;
  await renewed;
  assert.equal(Date.parse(attention.lastActivityAt), now, "the confirmed wait must reach the reviewer silence clock");
  first.close();
  const opened = await next.thread;
  t.after(opened.close);
  assert.notEqual(opened.id, first.id);
});

test("a queued worker refuses a login whose directory became readable during the wait", {
  skip: process.platform !== "linux", timeout: 15_000,
}, async t => {
  const { config, login } = install(t);
  const active = await startCodexReviewer(config, new AbortController().signal, () => {});
  t.after(active.close);
  let changed = false;
  await assert.rejects(startCodexReviewer(config, new AbortController().signal, () => {
    chmodSync(login, 0o755);
    changed = true;
    active.close();
  }), /unavailable/);
  assert.equal(changed, true);
});

test("denied sudo signals preserve a busy probe and cancel the waiting worker without retrying the signal", {
  skip: process.platform !== "linux", timeout: 20_000,
}, async t => {
  let deny = false;
  const attempts: number[] = [], closed: Promise<void>[] = [];
  const { config } = install(t, child => {
    if (!deny) return;
    const i = attempts.push(0) - 1;
    closed.push(new Promise<void>(resolve => child.once("close", () => resolve())));
    t.mock.method(child, "kill", () => {
      attempts[i]++;
      child.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM" }));
      return false;
    });
  });
  const probe = new CodexReviewer(config);
  t.after(() => probe.close());
  await probe.start();
  assert.ok(probe.ready());
  const active = await startCodexReviewer(config, new AbortController().signal, () => {});
  t.after(active.close);
  deny = true;
  const abort = new AbortController(), waiting = Promise.withResolvers<void>();
  t.after(() => abort.abort());
  const queued = startCodexReviewer(config, abort.signal, () => waiting.resolve());
  const checking = probe.start();
  await Promise.race([waiting.promise, queued.then(() => assert.fail("review already owns the login"))]);
  abort.abort();
  await assert.rejects(queued);
  await checking;
  await Promise.all(closed);
  assert.deepEqual(attempts, [1, 1]);
  assert.equal(probe.ready(), true);
});
