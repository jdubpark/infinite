import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex, Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { spritesConfigSchema } from "../packages/host/dist/sprites/config.js";
import { MEMBER_SERVICE, RUNNER, runnerDirectory } from "../packages/host/dist/sprites/launch-guest.js";
import { SPRITE_HOME, SPRITE_WORK } from "../packages/host/dist/sprites/launch-spec.js";
import { SpriteLinkClient } from "../packages/host/dist/sprites/link-client.js";
import { SpritesService } from "../packages/host/dist/sprites/service.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const git = (...args) => execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 32 * 1024 * 1024 });
const memberId = "smoke";
const fakeProvider = [
  'import {writeFileSync} from "node:fs"',
  'import {once} from "node:events"',
  'const uid = process.getuid()',
  'console.log("uid=" + uid)',
  'writeFileSync(".sprite-smoke", String(uid), {flag:"wx"})',
  'await once(process.stdin, "data")',
  'const response = await fetch(process.env.INFINITE_HOOK_URL + "/smoke", {',
  '  method:"POST", headers:{Authorization:"Bearer " + process.env.INFINITE_HOOK_TOKEN},',
  '  body:"smoke", signal:AbortSignal.timeout(10000)',
  '})',
  'process.exit(response.status === 204 && uid > 0 ? 0 : 1)',
].join("\n");

async function* bundle() {
  const child = spawn("git", ["bundle", "create", "-", "HEAD"], { cwd: root, stdio: ["ignore", "pipe", "ignore"] });
  const closed = once(child, "close").catch(() => [1]);
  try {
    yield* child.stdout;
    if ((await closed)[0] !== 0) throw new Error();
  } finally {
    if (child.exitCode === null) child.kill();
  }
}

async function verify(api, member, user) {
  let hooked = 0, output = "", started = false, sent = false;
  const dir = runnerDirectory(memberId);
  let finish;
  const exited = new Promise(resolve => { finish = resolve; });
  const link = new SpriteLinkClient({
    epoch: 1, outFrom: 0,
    async open() {
      const session = await api.openExec(member.name, { user: "root", argv: ["/usr/local/bin/node", RUNNER, "attach", "--dir", dir] });
      session.stderr.resume();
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
    const exit = await Promise.race([exited, delay(30000, null, { ref: false })]);
    if (!started || hooked !== 1 || exit?.code !== 0 || exit.lost || !output.includes("uid=" + user.uid)) throw new Error();
    const file = await api.exec(member.name, { user: "agent", cwd: SPRITE_WORK, argv: ["cat", ".sprite-smoke"], maxOutputBytes: 64 });
    if (file.exitStatus || file.stdout !== String(user.uid)) throw new Error();
  } finally {
    link.close();
  }
}

async function cleanup(host) {
  const records = host.ledger.records().reverse();
  let remaining = 0;
  for (const record of records) {
    const { name } = record;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const sprite = await host.api.getSprite(name);
        if (sprite) {
          if (!sprite.labels.includes(host.ownerLabel)) throw new Error();
          if (record.owner.kind === "team-member") await host.api.deleteService(name, MEMBER_SERVICE).catch(() => {});
          if (record.golden) await host.api.deleteCheckpoint(name, record.golden.checkpoint).catch(() => {});
          await host.api.deleteSprite(name);
        }
        host.ledger.markDeleted(name);
        break;
      } catch {
        if (attempt < 2) await delay(1000);
        else {
          remaining++;
          console.error("Verify cleanup for " + name);
        }
      }
    }
  }
  if (remaining) throw new Error();
}

let phase = "configuration";
let last = performance.now();
function timing(label) {
  console.log(label + " " + Math.round(performance.now() - last) + " ms");
  last = performance.now();
}

async function main() {
  const { INFINITE_SPRITES_TOKEN_FILE: tokenPath, INFINITE_SPRITES_PREFIX: namePrefix, INFINITE_CONFIG } = process.env;
  if (!tokenPath || !namePrefix) throw new Error();
  const settings = INFINITE_CONFIG ? JSON.parse(readFileSync(INFINITE_CONFIG, "utf8")).sprites : undefined;
  const config = spritesConfigSchema.parse({
    tokenPath, namePrefix, maxSprites: Math.min(2, settings?.maxSprites ?? 2), monthlyBudgetUsd: settings?.monthlyBudgetUsd,
    pricing: settings?.pricing ?? { cpuPerHour: 0, ramPerGibHour: 0, hotStoragePerGibHour: 0, coldStoragePerGibHour: 0 },
    golden: settings?.golden ?? { claudeVersion: "2.1.325" },
  });
  if (!settings?.pricing) console.log("Smoke uses an isolated two-Sprite count limit. No pricing configured.");
  const commit = git("rev-parse", "HEAD").toString().trim();
  const lockHash = createHash("sha256").update(git("show", commit + ":package-lock.json")).digest("hex");
  git("cat-file", "-e", commit + ":packages/host/src/sprites/runner.ts");
  const stateDir = mkdtempSync(join(tmpdir(), "sprites-smoke-"));
  let host;
  try {
    host = new SpritesService(config, stateDir, randomBytes(32));
    phase = "usage";
    await host.gate.refresh();
    timing(phase);
    phase = "golden";
    const image = await host.golden.ensure({ commit, lockHash }, () => Readable.from(bundle()));
    if (image.status !== "ready") throw new Error();
    timing(phase);
    phase = "launch";
    const member = await host.operations.launch({
      owner: { kind: "team-member", runId: "smoke", memberId }, source: image.name, seed: { baseCommit: commit },
      spec: {
        argv: ["/usr/local/bin/node", "--input-type=module", "-e", fakeProvider],
        user: image.user, provider: "antigravity", cwd: SPRITE_WORK, scratch: SPRITE_HOME + "/scratch",
        hookToken: randomBytes(32).toString("hex"), env: {}, cols: 80, rows: 24,
      },
      context: { smoke: true },
    });
    if (member.status !== "started") throw new Error();
    timing("started");
    phase = "provider and hook";
    await verify(host.api, member, image.user);
    timing(phase);
  } finally {
    try {
      if (host) {
        await host.close();
        await cleanup(host).catch(() => { phase = "cleanup"; throw new Error(); });
        timing("cleanup");
      }
    } finally {
      rmSync(stateDir, { force: true, recursive: true });
    }
  }
}

main().catch(() => {
  console.error("Sprite smoke failed during " + phase);
  process.exitCode = 1;
});
