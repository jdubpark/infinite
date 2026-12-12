import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Duplex, Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connectorId, spritesConfigSchema } from "../packages/host/dist/sprites/config.js";
import { GoldenBuildError } from "../packages/host/dist/sprites/golden-recipe.js";
import { RUNNER, runnerDirectory } from "../packages/host/dist/sprites/launch-guest.js";
import { cleanupSmoke, withSmokeLock } from "../packages/host/dist/sprites/smoke-state.js";
import { SPRITE_HOME, SPRITE_WORK } from "../packages/host/dist/sprites/launch-spec.js";
import { SpriteLinkClient } from "../packages/host/dist/sprites/link-client.js";
import { SpritesService } from "../packages/host/dist/sprites/service.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const git = (...args) => execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 32 * 1024 * 1024 });
const memberId = "smoke";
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

async function verify(api, member, user, gateway) {
  let hooked = 0, output = "", started = false, sent = false;
  const dir = runnerDirectory(memberId);
  let finish;
  const exited = new Promise(resolve => { finish = resolve; });
  const link = new SpriteLinkClient({
    epoch: 1, outFrom: 0,
    async open(signal) {
      const session = await api.openExec(member.name, { signal, tty: false, user: "root", cwd: "/", argv: ["/usr/local/bin/node", RUNNER, "attach", "--dir", dir] });
      session.stderr.resume();
      void session.exit.catch(() => finish(null));
      const stream = Duplex.from({ readable: session.stdout, writable: session.stdin });
      stream.on("error", () => {});
      return stream;
    },
    onState(event) {
      if (event.state === "up" && !sent) {
        sent = true;
        link.write("go\r");
      }
    },
    async onHook(frame) {
      if (frame.path !== "/hook/smoke" || frame.body !== "smoke") throw new Error();
      hooked++;
      return { status: 204, type: "", body: "" };
    },
    onRecord(frame) {
      if (frame.k === "started") started = frame.pid === member.record.pid;
      if (frame.k === "o") output += Buffer.from(frame.d, "base64").toString();
      if (frame.k === "x") finish(frame);
    },
  });
  try {
    const exit = await Promise.race([exited, delay(45_000, null, { ref: false, signal: stop.signal })]);
    const lines = output.replaceAll("\r", "").split("\n").filter(line => /^(PASS|FAIL) [a-z-]+(?: [a-z0-9=, ]+)?$/.test(line));
    for (const line of lines) console.log(line);
    const checks = ["uid", "identity", "fds", "tty", "parent-environ", "parent-signal", "runner-directory", "attach-socket", "sprite-env", "management-tcp", "hook"];
    if (gateway) checks.push("gateway");
    if (!started || hooked !== 1 || exit?.code !== 0 || exit.lost || !lines.includes("PASS uid " + user.uid)
      || checks.some(name => !lines.some(line => line.split(" ", 2).join(" ") === "PASS " + name))) throw new Error();
    const file = await api.exec(member.name, { user: "agent", cwd: SPRITE_WORK, argv: ["cat", ".sprite-smoke"], maxOutputBytes: 64 });
    if (file.exitStatus || file.stdout !== String(user.uid)) throw new Error();
  } finally {
    link.close();
  }
}

let phase = "configuration";
let last = performance.now();
function timing(label) {
  console.log(label + " " + Math.round(performance.now() - last) + " ms");
  last = performance.now();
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
    phase = "cleanup";
    await cleanSaved(config, parent);
    return timing(phase);
  }
  if (!settings?.pricing) console.log("Smoke uses an isolated two-Sprite count limit. No pricing configured.");
  const connector = connectorId.optional().parse(process.env.INFINITE_SMOKE_CONNECTOR);
  const commit = git("rev-parse", "HEAD").toString().trim();
  const lockHash = createHash("sha256").update(git("show", commit + ":package-lock.json")).digest("hex");
  git("cat-file", "-e", commit + ":packages/host/src/sprites/sandbox.ts");
  const stateDir = mkdtempSync(join(parent, "run-"));
  const key = randomBytes(32);
  writeFileSync(join(stateDir, "key"), key, { mode: 0o600, flag: "wx", flush: true });
  const host = new SpritesService(config, stateDir, key, { smoke: true });
  try {
    phase = "usage";
    await host.gate.refresh();
    timing(phase);
    phase = "golden";
    const image = await host.golden.ensure({ commit, lockHash }, () => Readable.from(bundle(commit)), stop.signal);
    if (image.status !== "ready") throw new Error();
    stop.signal.throwIfAborted();
    const source = await host.api.getSprite(image.name);
    if (!source?.labels.includes("infinite-smoke") || !["warm_stopped", "stopped", "warm", "cold"].includes(source.status)) throw new Error();
    timing("golden stopped");
    phase = "launch";
    stop.signal.throwIfAborted();
    const member = await host.operations.launch({
      owner: { kind: "team-member", runId: "smoke", memberId }, source: image.name, seed: { baseCommit: commit },
      spec: {
        argv: ["/usr/local/bin/node", "--input-type=module", "-e", fakeProvider, runnerDirectory(memberId),
          String(image.user.uid), String(image.user.gid), image.user.home, connector ? "gateway" : "offline"],
        user: image.user, provider: "antigravity", cwd: SPRITE_WORK, scratch: SPRITE_HOME + "/scratch",
        hookToken: randomBytes(32).toString("hex"), env: { NO_PROXY: "127.0.0.1,localhost" }, cols: 80, rows: 24,
        gateways: connector ? [{ env: "CLOUD_CODE_URL", connector }] : [],
      },
      context: { smoke: true },
    });
    if (member.status !== "started") {
      if (member.status === "failed") console.error(member.reason);
      throw new Error();
    }
    stop.signal.throwIfAborted();
    const fork = await host.api.getSprite(member.name);
    if (fork?.autoIdle !== false || !fork.labels.includes("infinite-smoke")) throw new Error();
    timing("started with auto_idle false");
    phase = "privileged service control";
    const control = await host.api.exec(member.name, { user: "root", cwd: "/", argv: ["sprite-env", "service", "list"], maxOutputBytes: 1024 });
    if (control.exitStatus !== 0) throw new Error();
    console.log("PASS root-service-list");
    phase = "provider and hook";
    await verify(host.api, member, image.user, connector);
    timing(phase);
  } finally {
    await cleanRun(host, stateDir, config).catch(() => { phase = "cleanup"; throw new Error(); });
    timing("cleanup");
  }
}

main().catch(error => {
  if (error instanceof GoldenBuildError) console.error(error.message);
  console.error("Sprite smoke failed during " + phase);
  if (phase === "cleanup") console.error("Retry with node scripts/sprites-smoke.mjs --cleanup");
  process.exitCode ||= 1;
});
