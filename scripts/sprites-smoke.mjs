import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Duplex, Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { collectBundle, collectManifest } from "../packages/host/dist/sprites/collect.js";
import { collectScratch } from "../packages/host/dist/sprites/collect-scratch.js";
import { connectorId, spritesConfigSchema } from "../packages/host/dist/sprites/config.js";
import { GoldenBuildError } from "../packages/host/dist/sprites/golden-recipe.js";
import { lockMember, memberCommands } from "../packages/host/dist/sprites/guest-boot.js";
import { RUNNER, runnerDirectory } from "../packages/host/dist/sprites/launch-guest.js";
import { cleanupSmoke, withSmokeLock } from "../packages/host/dist/sprites/smoke-state.js";
import { SPRITE_HOME, SPRITE_WORK } from "../packages/host/dist/sprites/launch-spec.js";
import { SpriteLinkClient } from "../packages/host/dist/sprites/link-client.js";
import { SPRITE_SCRATCH } from "../packages/host/dist/sprites/member-types.js";
import { SpritesService } from "../packages/host/dist/sprites/service.js";
import { isSuspendedSpriteStatus } from "../packages/host/dist/sprites/types.js";
import { applySpriteWork } from "../packages/host/dist/team-workspace.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const git = (...args) => execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 32 * 1024 * 1024 });
const memberId = "smoke";
const WATCHDOG_DISCONNECT_BUDGET_MS = 30_000;
const WATCHDOG_INACTIVITY_BUDGET_MS = 120_000;
const WATCHDOG_STOP_GRACE_MS = 5_000;
const WATCHDOG_DRAIN_GRACE_MS = 5_000;
const WATCHDOG_DETACH_MARGIN_MS = 20_000;
const fakeProvider = readFileSync(new URL("./sprites-smoke-provider.mjs", import.meta.url), "utf8");
const stop = new AbortController();
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  process.on(signal, () => {
    if (stop.signal.aborted) return;
    process.exitCode = code;
    stop.abort();
    console.error("Stopping the Sprite smoke. Cleanup will run after the current operation settles.");
  });
}

async function* bundle(commit) {
  if (git("rev-parse", "HEAD").toString().trim() !== commit) throw new Error();
  const child = spawn("git", ["bundle", "create", "-", "HEAD"], { cwd: root, stdio: ["ignore", "pipe", "ignore"] });
  const closed = once(child, "close").catch(() => [1]);
  try {
    yield* child.stdout;
    if ((await closed)[0] !== 0) throw new Error();
  } finally {
    if (child.exitCode === null) child.kill();
  }
}

let phase = "configuration";

async function check(name, action) {
  const prior = phase;
  phase = name;
  const start = performance.now();
  try {
    const result = await action();
    if (result === false) throw new Error();
    console.log("PASS " + name + " " + Math.round(performance.now() - start) + " ms");
    phase = prior;
    return result;
  } catch (error) {
    console.log("FAIL " + name);
    throw error;
  }
}

async function rootOutput(api, name, argv) {
  const result = await api.exec(name, { user: "root", cwd: "/", argv, signal: stop.signal, maxOutputBytes: 65536 });
  if (result.exitStatus !== 0 || result.truncated) throw new Error();
  return result.stdout;
}

async function writablePaths(api, name, before) {
  const text = await rootOutput(api, name, ["find", "/.sprite", "/.fly", "-xdev", "!", "-type", "l", "-perm", "-o+w"]);
  const expected = before ? "/.sprite/api.sock\n/.sprite/log" : "/.sprite/log";
  return text.replace(/\n$/, "").split("\n").sort().join("\n") === expected;
}

async function schedulers(api, name) {
  const tools = ["cron", "crond", "crontab", "at", "atd", "atq"];
  const result = await rootOutput(api, name, ["/bin/sh", "-eu", "-c", `
    PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
    for tool do
      if command -v "$tool" >/dev/null; then printf 1; else printf 0; fi
    done
  `, "schedulers", ...tools]);
  if (!/^[01]+$/.test(result) || result.length !== tools.length) return false;
  console.log("INFO " + tools.map((tool, i) => tool + "=" + (result[i] === "1" ? "present" : "absent")).join(" "));
  return true;
}

async function protectedSocket(api, name) {
  const text = await rootOutput(api, name, ["stat", "-c", "%U:%G %a", "/.sprite/api.sock"]);
  return text.trim() === "root:sprite 660";
}

async function bootId(api, name) {
  const id = (await rootOutput(api, name, ["cat", "/proc/sys/kernel/random/boot_id"])).trim();
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) throw new Error();
  return id;
}

function providerChecks(prefix, output, user, gateway) {
  const lines = output.replaceAll("\r", "").split("\n").filter(line => /^(PASS|FAIL) /.test(line));
  for (const line of output.replaceAll("\r", "").split("\n")) {
    if (line.startsWith("INFO ")) console.log(prefix + line.replace(/[^\x20-\x7e]/g, "?").slice(0, 200));
  }
  let passed = true;
  function report(label, detailPattern = /^$/, expected = detailPattern) {
    const matches = lines.filter(line => line.split(" ")[1] === label);
    const [verdict, , ...parts] = (matches[0] ?? "").split(" ");
    const detail = parts.join(" ");
    const valid = detailPattern.test(detail);
    const ok = matches.length === 1 && verdict === "PASS" && valid && expected.test(detail);
    console.log((ok ? "PASS " : "FAIL ") + prefix + label + (valid && detail ? " " + detail : ""));
    passed &&= ok;
    return valid ? detail : "";
  }
  report("uid", new RegExp("^" + user.uid + "$"));
  report("identity");
  report("fds", /^\d+(?:,\d+(?:=node|=unexpected)?)*$/);
  report("tty", /^uid=\d+ mode=[0-7]+$/);
  for (const name of [
    "parent-environ", "parent-signal", "runner-directory", "attach-socket", "api-socket", "runner-write",
    "pty-write", "state-write", "state-create", "sudo", "sprite-env", "management-tcp", "workspace-write", "hook",
  ]) report(name);
  for (const table of ["tcp", "tcp6"]) {
    const count = Number(report("listeners-" + table, /^[1-9]\d*$/));
    if (count > lines.length) return false;
    for (let i = 0; i < count; i++) {
      for (const address of ["ipv4", "ipv6", "eth0"]) report(`listener-${table}-${i}-${address}`);
    }
  }
  if (gateway) report("gateway", /^status=\d{1,3}$/, /^status=2\d\d$/);
  else report("gateway", /^skipped$/);
  return passed && !lines.some(line => line.startsWith("FAIL "));
}

async function verify(api, member, user, gateway, argv, outFrom = 0) {
  let hooked = 0, output = "", started = false, requested = !outFrom, earlyRecord = false;
  const prefix = outFrom ? "reboot-" : "";
  const dir = runnerDirectory(memberId);
  const ready = Promise.withResolvers();
  const exited = Promise.withResolvers();
  const timeout = () => delay(60_000, null, { ref: false, signal: stop.signal });
  const link = new SpriteLinkClient({
    epoch: outFrom ? 2 : 1, outFrom,
    async open(signal) {
      await lockMember(api, member.name, user, signal);
      const session = await api.openExec(member.name, { signal, tty: false, user: "root", cwd: "/", argv: ["/usr/local/bin/node", RUNNER, "attach", "--dir", dir] });
      session.stderr.resume();
      const stream = Duplex.from({ readable: session.stdout, writable: session.stdin });
      void session.exit.catch(() => stream.destroy());
      stream.on("error", () => {});
      return stream;
    },
    onState(event) {
      if (event.state === "up") ready.resolve(true);
      if (event.state === "failed") {
        ready.resolve(false);
        exited.resolve(null);
      }
    },
    async onHook(frame) {
      if (frame.path !== "/hook/smoke" || frame.body !== "smoke") throw new Error();
      hooked++;
      return { status: 204, type: "", body: "" };
    },
    onRecord(frame) {
      if (!requested) {
        earlyRecord = true;
        return;
      }
      if (frame.k === "started") started = frame.n === outFrom + 1 && (outFrom > 0 || frame.pid === member.record.pid);
      if (frame.k === "o") output += Buffer.from(frame.d, "base64").toString();
      if (frame.k === "x") exited.resolve(frame);
    },
  });
  try {
    await check(prefix + "link", async () => await Promise.race([ready.promise, timeout()]) === true);
    await check(prefix + "socket-mode", () => protectedSocket(api, member.name));
    await check(prefix + "writable-after", () => writablePaths(api, member.name, false));
    if (outFrom) {
      await check("reboot-idle", () => !earlyRecord);
      requested = true;
      link.relaunch(argv);
    }
    link.write("go\r");
    const exit = await Promise.race([exited.promise, timeout()]);
    const passed = providerChecks(prefix, output, user, gateway);
    await check(prefix + (outFrom ? "relaunch" : "start-pid"), () => started);
    await check(prefix + "hook-count", () => hooked === 1);
    await check(prefix + "exit", () => exit?.code === 0 && !exit.lost && !exit.signal && !exit.failed);
    if (!passed) throw new Error();
    await check(prefix + "workspace-read", async () => {
      await lockMember(api, member.name, user, stop.signal);
      const file = await api.exec(member.name, { user: "agent", cwd: SPRITE_WORK, argv: ["cat", argv.at(-1)], maxOutputBytes: 64 });
      return !file.exitStatus && !file.truncated && file.stdout === String(user.uid);
    });
    if (outFrom) await check("relaunch-socket-mode", () => protectedSocket(api, member.name));
    return exit.n;
  } finally {
    link.close();
  }
}

async function reclaimProbe(host, name) {
  try {
    await host.api.stopSprite(name, { cold: true }).catch(() => {});
    await host.api.deleteSprite(name);
    host.ledger.markDeleted(name);
  } catch {}
}

async function verifyWatchdogV3(host, image, commit) {
  const wdMemberId = "smoke-wd";
  const dir = runnerDirectory(wdMemberId);
  await host.gate.refresh(stop.signal);
  stop.signal.throwIfAborted();
  const launched = await host.operations.launch({
    owner: { kind: "team-member", runId: "smoke", memberId: wdMemberId },
    source: image.name,
    seed: { baseCommit: commit },
    spec: {
      argv: ["/bin/sh", "-c", "while true; do sleep 60; done"],
      user: image.user,
      provider: "antigravity",
      cwd: SPRITE_WORK,
      scratch: SPRITE_SCRATCH,
      hookToken: randomBytes(32).toString("hex"),
      env: { NO_PROXY: "127.0.0.1,localhost" },
      cols: 80,
      rows: 24,
      gateways: [],
      watchdog: {
        enabled: true,
        disconnectBudgetMs: WATCHDOG_DISCONNECT_BUDGET_MS,
        inactivityBudgetMs: WATCHDOG_INACTIVITY_BUDGET_MS,
        stopGraceMs: WATCHDOG_STOP_GRACE_MS,
        drainGraceMs: WATCHDOG_DRAIN_GRACE_MS,
      },
    },
    context: { smoke: "watchdog-v3" },
  });
  if (launched.status !== "started") throw new Error("Could not launch watchdog-v3 smoke Sprite");
  try {
    const openAttach = async signal => {
      await lockMember(host.api, launched.name, image.user, signal);
      const session = await host.api.openExec(launched.name, {
        signal, tty: false, user: "root", cwd: "/", argv: ["/usr/local/bin/node", RUNNER, "attach", "--dir", dir],
      });
      session.stderr.resume();
      const stream = Duplex.from({ readable: session.stdout, writable: session.stdin });
      void session.exit.catch(() => stream.destroy());
      stream.on("error", () => {});
      return stream;
    };
    const acked = Promise.withResolvers();
    let negotiated;
    let grantSent = false;
    const first = new SpriteLinkClient({
      linkVersion: 3,
      epoch: 1,
      outFrom: 0,
      open: openAttach,
      onWelcomeV3(welcome) {
        negotiated = welcome;
      },
      onReplayComplete() {
        if (!negotiated || grantSent) return;
        grantSent = first.sendWatchdogGrant({
          grantSeq: 1,
          attempt: negotiated.attempt,
          guestBoot: negotiated.guestBoot,
          disconnectBudgetMs: WATCHDOG_DISCONNECT_BUDGET_MS,
          inactivityBudgetMs: WATCHDOG_INACTIVITY_BUDGET_MS,
        });
      },
      onWatchdogAck(ack) { acked.resolve(ack); },
      onRecord() {},
      async onHook() { return { status: 204, type: "", body: "" }; },
    });
    try {
      const ack = await Promise.race([acked.promise, delay(30_000, null, { signal: stop.signal })]);
      if (!grantSent || !negotiated?.caps.includes("watchdog") || !ack?.accepted || ack.grantSeq !== 1) {
        throw new Error("v3 watchdog grant failed");
      }
    } finally {
      first.close();
    }
    await delay(
      WATCHDOG_DISCONNECT_BUDGET_MS + WATCHDOG_STOP_GRACE_MS + WATCHDOG_DRAIN_GRACE_MS + WATCHDOG_DETACH_MARGIN_MS,
      undefined,
      { signal: stop.signal },
    );
    const expiredExit = Promise.withResolvers();
    const refusedRelaunch = Promise.withResolvers();
    const second = new SpriteLinkClient({
      linkVersion: 3,
      epoch: 2,
      outFrom: 0,
      open: openAttach,
      onRecord(frame) {
        if (frame.k === "x" && frame.watchdog && !frame.failed) expiredExit.resolve(frame);
        if (frame.k === "x" && frame.failed === "watchdog") refusedRelaunch.resolve(frame);
      },
      onState(event) {
        if ((event.state === "error" || event.state === "failed") && event.code === "expired") {
          refusedRelaunch.resolve({ failed: "watchdog" });
        }
      },
      async onHook() { return { status: 204, type: "", body: "" }; },
    });
    try {
      const exit = await Promise.race([expiredExit.promise, delay(30_000, null, { signal: stop.signal })]);
      if (!exit || exit.watchdog?.cause !== "disconnect" || exit.drain !== "failed" || exit.tailComplete !== false) {
        throw new Error("Missing or untruthful watchdog disconnect exit");
      }
      try { second.relaunch(["/bin/sh", "-c", "echo should-not-run"]); } catch {}
      const refused = await Promise.race([refusedRelaunch.promise, delay(15_000, null, { signal: stop.signal })]);
      if (!refused || refused.failed !== "watchdog") throw new Error("Relaunch was not refused after watchdog expiry");
    } finally {
      second.close();
    }
    return true;
  } finally {
    await reclaimProbe(host, launched.name);
  }
}

async function verifyIdleSuspend(host, image, commit, stateDir) {
  const idleMemberId = "smoke-idle";
  await host.gate.refresh(stop.signal);
  stop.signal.throwIfAborted();
  const launched = await host.operations.launch({
    owner: { kind: "team-member", runId: "smoke", memberId: idleMemberId },
    source: image.name,
    seed: { baseCommit: commit },
    idlePolicy: { mode: "suspend", idleTimeoutMs: 300_000 },
    spec: {
      argv: ["/bin/sh", "-c", "echo smoke-idle > .smoke-idle-file && echo scratch > /home/agent/scratch/idle.txt"],
      user: image.user,
      provider: "antigravity",
      cwd: SPRITE_WORK,
      scratch: SPRITE_SCRATCH,
      hookToken: randomBytes(32).toString("hex"),
      env: { NO_PROXY: "127.0.0.1,localhost" },
      cols: 80,
      rows: 24,
      gateways: [],
      watchdog: {
        enabled: true,
        disconnectBudgetMs: WATCHDOG_DISCONNECT_BUDGET_MS,
        inactivityBudgetMs: WATCHDOG_INACTIVITY_BUDGET_MS,
        stopGraceMs: WATCHDOG_STOP_GRACE_MS,
        drainGraceMs: WATCHDOG_DRAIN_GRACE_MS,
      },
    },
    context: { smoke: "idle-suspend" },
  });
  if (launched.status !== "started") throw new Error("Could not launch idle-suspend smoke Sprite");
  try {
    const end = performance.now() + 420_000;
    let suspended = false;
    while (performance.now() < end) {
      const summary = await host.api.getSprite(launched.name, stop.signal);
      if (summary && isSuspendedSpriteStatus(summary.status)) { suspended = true; break; }
      await delay(10_000, undefined, { signal: stop.signal });
    }
    if (!suspended) throw new Error("Idle smoke Sprite did not suspend");
    await lockMember(host.api, launched.name, image.user, stop.signal);
    const cmds = memberCommands(host.api, launched.name, image.user);
    const manifest = await collectManifest(cmds, launched.name, commit, stop.signal);
    const bundleBytes = await collectBundle(cmds, launched.name, commit, manifest, stop.signal);
    const verifyDir = mkdtempSync(join(stateDir, "idle-verify-"));
    const scratchOut = mkdtempSync(join(stateDir, "idle-scratch-"));
    try {
      execFileSync("git", ["clone", "--no-checkout", root, verifyDir], { cwd: root, stdio: ["ignore", "pipe", "ignore"] });
      execFileSync("git", ["checkout", "-q", commit], { cwd: verifyDir, stdio: ["ignore", "pipe", "ignore"] });
      const placement = { name: launched.name, cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH };
      await applySpriteWork(verifyDir, commit, manifest, bundleBytes, undefined, stop.signal, placement, () => {});
      if (readFileSync(join(verifyDir, ".smoke-idle-file"), "utf8") !== "smoke-idle\n") {
        throw new Error("Idle collected workspace file did not match guest write");
      }
      const truncated = await collectScratch(cmds, launched.name, scratchOut, verifyDir, undefined, stop.signal);
      if (truncated || readFileSync(join(scratchOut, "idle.txt"), "utf8") !== "scratch\n") {
        throw new Error("Idle collected scratch did not match guest write or was truncated");
      }
      return bundleBytes.length > 0;
    } finally {
      rmSync(verifyDir, { recursive: true, force: true });
      rmSync(scratchOut, { recursive: true, force: true });
    }
  } finally {
    await reclaimProbe(host, launched.name);
  }
}

async function cleanRun(host, stateDir, config) {
  await host.close();
  await cleanupSmoke(host, config);
  rmSync(stateDir, { force: true, recursive: true });
}

async function cleanSaved(config, parent) {
  let failures = 0;
  for (const entry of readdirSync(parent, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^run-[a-zA-Z0-9]{6}$/.test(entry.name)) continue;
    const dir = join(parent, entry.name);
    try {
      const file = join(dir, "key");
      const info = lstatSync(file);
      if (!info.isFile() || info.size !== 32 || (info.mode & 0o077) || info.uid !== process.getuid()) throw new Error();
      await cleanRun(new SpritesService(config, dir, readFileSync(file), { smoke: true }), dir, config);
    } catch {
      console.error("Could not finish cleanup for " + entry.name);
      failures++;
    }
  }
  if (failures) throw new Error();
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== "--cleanup")) throw new Error();
  const { INFINITE_SPRITES_TOKEN_FILE: tokenPath, INFINITE_SPRITES_PREFIX: namePrefix, INFINITE_CONFIG } = process.env;
  if (!tokenPath || !namePrefix) throw new Error();
  const settings = !args.length && INFINITE_CONFIG ? JSON.parse(readFileSync(INFINITE_CONFIG, "utf8")).sprites : undefined;
  const config = spritesConfigSchema.parse({
    tokenPath, namePrefix, maxSprites: Math.min(2, settings?.maxSprites ?? 2), monthlyBudgetUsd: settings?.monthlyBudgetUsd,
    pricing: settings?.pricing ?? { cpuPerHour: 0, ramPerGibHour: 0, hotStoragePerGibHour: 0, coldStoragePerGibHour: 0 },
    golden: settings?.golden ?? { claudeVersion: "2.1.325" },
  });
  const parent = join(root, ".local", "sprites-smoke", config.namePrefix);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  phase = "prefix lock";
  await withSmokeLock(parent, () => run(parent, args, config, settings));
}

async function run(parent, args, config, settings) {
  phase = "configuration";
  if (args.length) {
    return check("cleanup", () => cleanSaved(config, parent));
  }
  if (!settings?.pricing) console.log("Smoke uses an isolated two-Sprite count limit. No pricing configured.");
  const connector = connectorId.optional().parse(process.env.INFINITE_SMOKE_CONNECTOR);
  const commit = git("rev-parse", "HEAD").toString().trim();
  await check("source", () => git("cat-file", "-e", commit + ":scripts/cloud-check/npm-shell.sh"));
  const stateDir = mkdtempSync(join(parent, "run-"));
  const key = randomBytes(32);
  writeFileSync(join(stateDir, "key"), key, { mode: 0o600, flag: "wx", flush: true });
  const host = new SpritesService(config, stateDir, key, { smoke: true });
  try {
    await check("usage", async () => {
      await host.gate.refresh(stop.signal);
      stop.signal.throwIfAborted();
      return host.gate.status().hold === null;
    });
    const image = await check("golden", async () => {
      let inspected = false;
      const result = await host.golden.ensure({ projectId: "smoke", commit }, () => Readable.from(bundle(commit)), stop.signal, async name => {
        await check("writable-before", () => writablePaths(host.api, name, true));
        await check("schedulers", () => schedulers(host.api, name));
        inspected = true;
      });
      if (result.status !== "ready" || !inspected) throw new Error();
      return result;
    });
    stop.signal.throwIfAborted();
    await check("golden-cold", async () => {
      const source = await host.api.getSprite(image.name);
      return !!source?.labels.includes("infinite-smoke") && ["stopped", "cold"].includes(source.status);
    });
    stop.signal.throwIfAborted();
    const provider = ["/usr/local/bin/node", "--input-type=module", "-e", fakeProvider, runnerDirectory(memberId),
      String(image.user.uid), String(image.user.gid), image.user.home, connector ? "gateway" : "offline"];
    const argv = [...provider, ".sprite-smoke"];
    const member = await check("launch", async () => {
      const result = await host.operations.launch({
        owner: { kind: "team-member", runId: "smoke", memberId }, source: image.name, seed: { baseCommit: commit },
        spec: {
          argv, user: image.user, provider: "antigravity", cwd: SPRITE_WORK, scratch: SPRITE_HOME + "/scratch",
          hookToken: randomBytes(32).toString("hex"), env: { NO_PROXY: "127.0.0.1,localhost" }, cols: 80, rows: 24,
          gateways: connector ? [{ env: "CLOUD_CODE_URL", connector }] : [],
        },
        context: { smoke: true },
      });
      if (result.status === "failed") console.error(result.reason);
      if (result.status !== "started") throw new Error();
      return result;
    });
    stop.signal.throwIfAborted();
    const { api } = host;
    await check("member-auto-idle-off", async () => {
      const fork = await api.getSprite(member.name);
      return fork?.autoIdle === false && fork.labels.includes("infinite-smoke");
    });
    await check("root-service-list", () => rootOutput(api, member.name, ["/.sprite/bin/sprite-env", "service", "list"]));
    const before = await check("boot-id", () => bootId(api, member.name));
    const cursor = await check("provider", () => verify(api, member, image.user, connector, argv));
    stop.signal.throwIfAborted();
    await check("warm-stop", async () => {
      await api.stopSprite(member.name);
      return ["warm_stopped", "warm"].includes((await api.getSprite(member.name))?.status);
    });
    await check("wake-exec", async () => {
      await lockMember(api, member.name, image.user, stop.signal);
      return await bootId(api, member.name) !== before;
    });
    await check("reboot-provider", () => verify(api, member, image.user, connector, [...provider, ".sprite-smoke-reboot"], cursor));
    await check("reclaim-probe", () => reclaimProbe(host, member.name));
    await check("watchdog-v3", () => verifyWatchdogV3(host, image, commit));
    if (process.env.INFINITE_SMOKE_IDLE === "1") {
      await check("idle-suspend-collect", () => verifyIdleSuspend(host, image, commit, stateDir));
    }
  } finally {
    await check("cleanup", () => cleanRun(host, stateDir, config));
  }
}

main().catch(error => {
  if (error instanceof GoldenBuildError) console.error(error.message);
  console.error("Sprite smoke failed during " + phase);
  if (phase === "cleanup") console.error("Retry with node scripts/sprites-smoke.mjs --cleanup");
  process.exitCode ||= 1;
});
