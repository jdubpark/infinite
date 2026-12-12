import { setTimeout as delay } from "node:timers/promises";
import { SpritesHttpError } from "./api.js";
import { SPRITE_WORK, spriteStartedSchema, type SpriteStarted } from "./launch-spec.js";
import type { PendingLaunch } from "./launch-store.js";
import type { SpriteHost } from "./service.js";
import type { SpriteExecInput, SpritesApi } from "./types.js";

export const MEMBER_SERVICE = "member-runner";
export const RUNNER = "/opt/infinite/packages/host/dist/sprites/runner.js";

export function runnerDirectory(memberId: string): string {
  return "/var/lib/infinite-runner/" + memberId;
}

export async function forkMember(host: SpriteHost, op: PendingLaunch): Promise<void> {
  const { api, ledger, ownerLabel } = host;
  const { name, source, checkpoint } = op;
  const reservation = ledger.get(name);
  const labels = [ownerLabel, "infinite-member"];
  let sprite = await api.getSprite(name);
  let created = false;
  if (!sprite) {
    if (reservation?.state !== "creating") throw new Error("Missing Sprite reservation");
    try {
      sprite = await api.forkSprite(source, checkpoint, { name, labels });
      created = true;
    } catch (error) {
      sprite = await api.getSprite(name);
      if (!sprite) {
        if (!(error instanceof SpritesHttpError) || error.status !== 403) throw error;
        await api.forkSprite(source, checkpoint, { name });
        await api.updateSprite(name, { labels });
        return;
      }
    }
  }
  if (!created && !sprite.labels.includes(ownerLabel)) {
    ledger.markDeleted(name);
    throw new Error("Unexpected Sprite owner");
  }
  const current = sprite.labels;
  if (labels.some(label => !current.includes(label))) await api.updateSprite(name, { labels });
}

export async function writeLaunch(api: SpritesApi, op: PendingLaunch): Promise<void> {
  const dir = runnerDirectory(op.owner.memberId);
  async function run(input: SpriteExecInput) {
    const result = await api.exec(op.name, input);
    if (result.exitStatus !== 0) throw new Error("Could not write Sprite launch files");
  }
  await run({ user: "root", argv: ["install", "-d", "-m", "0700", dir] });
  await run({ user: "agent", argv: ["install", "-d", "-m", "0700", op.spec.scratch] });
  await run({
    user: "agent", cwd: SPRITE_WORK, argv: ["install", "-o", "agent", "-m", "0600", "/dev/stdin", ".git/infinite-team-context.json"],
    stdin: JSON.stringify(op.context) + "\n",
  });
  await run({
    user: "root", argv: ["install", "-m", "0600", "/dev/stdin", dir + "/launch.json"],
    stdin: JSON.stringify(op.spec) + "\n",
  });
}

function readStarted(text: string): SpriteStarted | undefined {
  for (const line of text.split("\n").slice(0, -1)) {
    if (!line.trim()) continue;
    const record = spriteStartedSchema.safeParse(JSON.parse(line));
    if (record.success) return record.data;
  }
  return undefined;
}

export async function startMember(api: SpritesApi, op: PendingLaunch, timeoutMs: number): Promise<SpriteStarted | undefined> {
  const dir = runnerDirectory(op.owner.memberId);
  if (!await api.getService(op.name, MEMBER_SERVICE)) {
    await api.putService(op.name, MEMBER_SERVICE, {
      process: { argv: ["/usr/local/bin/node", RUNNER, "serve", "--dir", dir] },
      restart: "always",
    });
  }
  const deadline = performance.now() + timeoutMs;
  const signal = AbortSignal.timeout(timeoutMs);
  while (performance.now() < deadline) {
    try {
      const result = await api.exec(op.name, {
        user: "root", argv: ["head", "-c", "65536", dir + "/out.jsonl"],
        maxOutputBytes: 65536, timeoutMs: Math.max(1, Math.min(5000, Math.ceil(deadline - performance.now()))), signal,
      });
      if (!result.exitStatus) {
        const started = readStarted(result.stdout);
        if (started) return started;
      }
    } catch {
      if (signal.aborted) break;
    }
    await delay(Math.max(0, Math.min(250, deadline - performance.now())));
  }
  return undefined;
}

export async function runnerFailure(api: SpritesApi, name: string): Promise<string> {
  const logs = await api.serviceLogs(name, MEMBER_SERVICE, { tailBytes: 4096 }).catch(() => undefined);
  const diagnostic = logs?.match(/\b(?:EACCES|ENOENT|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|EADDRINUSE|Cannot find module|Permission denied|Could not start Sprite runner|Provider executable unavailable)\b/i);
  const detail = diagnostic?.[0] ?? (logs === undefined ? "logs unavailable" : logs ? "logs redacted" : "empty logs");
  return "Sprite runner did not report started (" + detail + ")";
}
