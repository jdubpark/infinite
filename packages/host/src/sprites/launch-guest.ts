import { setTimeout as delay } from "node:timers/promises";
import { NOOP_TRACER, type ConformanceTracer } from "../conformance/trace.js";
import { LaunchHeldError } from "../host-load.js";
import { retrySprite, SpritesHttpError } from "./api.js";
import { SPRITE_SCRIPT_SHELL, SPRITE_TMP, SPRITE_WORK, type SpriteStarted } from "./launch-spec.js";
import { SPRITE_SCRATCH } from "./member-types.js";
import type { PendingLaunch } from "./launch-store.js";
import { outRecordSchema } from "./link-protocol.js";
import { syncNpmShell } from "./seed.js";
import type { SpriteHost } from "./service.js";
import { assertSpriteOwner } from "./sweep.js";
import type { SpriteExecInput, SpriteIdlePolicy, SpritesApi, SpriteSummary } from "./types.js";

export const MEMBER_SERVICE = "member-runner";
export const RUNNER = "/opt/infinite/packages/host/dist/sprites/runner.js";

export class SpriteSetupError extends Error {}

export class SpriteConnectorHeld extends LaunchHeldError {
  constructor(provider: "Codex" | "Antigravity" = "Antigravity") { super(`Waiting for the Sprite ${provider} connector.`); }
}

export type BeforeStart = (owner: PendingLaunch["owner"], name: string, provider: PendingLaunch["spec"]["provider"]) => void;

export function runnerDirectory(memberId: string): string {
  return "/var/lib/infinite-runner/" + memberId;
}

export function assertSpriteIdlePolicy(sprite: SpriteSummary, policy: SpriteIdlePolicy): void {
  if (policy.mode === "off") {
    if (sprite.autoIdle === true) throw new SpriteSetupError("The member Sprite has auto idle enabled");
    return;
  }
  if (sprite.idleConfig?.autoIdle !== "suspend" || sprite.idleConfig.idleTimeoutMs !== policy.idleTimeoutMs) {
    throw new SpriteSetupError("The member Sprite did not confirm substrate idle suspend configuration");
  }
}

export async function forkMember(
  host: SpriteHost,
  op: Pick<PendingLaunch, "name" | "source" | "checkpoint" | "idlePolicy">,
  role: "infinite-member" | "infinite-check" = "infinite-member",
  tracer: ConformanceTracer = NOOP_TRACER,
  verifyIdlePolicy: typeof assertSpriteIdlePolicy = assertSpriteIdlePolicy,
): Promise<void> {
  const { api, ledger, ownerLabel } = host;
  const { name, source, checkpoint } = op;
  const policy: SpriteIdlePolicy = op.idlePolicy ?? { mode: "off" };
  const labels = [ownerLabel, role];
  if (host.smoke) labels.push("infinite-smoke");
  let inherit = false;
  const sprite = await retrySprite(async () => {
    const existing = await api.getSprite(name);
    if (existing) return existing;
    for (;;) {
      const golden = await api.getSprite(source);
      if (!golden) throw new SpriteSetupError("Missing golden Sprite");
      assertSpriteOwner(golden, ownerLabel);
      if (golden.autoIdle === true) throw new SpriteSetupError("The golden Sprite has auto idle enabled");
      if (ledger.get(name)?.state !== "creating") throw new SpriteSetupError("Missing Sprite reservation");
      try {
        return await api.forkSprite(source, checkpoint, inherit ? { name } : { name, labels });
      } catch (error) {
        const created = await api.getSprite(name);
        if (created) return created;
        if (inherit || !(error instanceof SpritesHttpError) || error.status !== 403) throw error;
        inherit = true;
      }
    }
  }, true);
  assertSpriteOwner(sprite, ownerLabel);
  if (policy.mode === "suspend") {
    await retrySprite(() => api.updateSprite(name, {
      config: { auto_idle: "suspend", idle_timeout_ms: policy.idleTimeoutMs },
    }));
    const verified = await retrySprite(() => api.getSprite(name));
    if (!verified) throw new SpriteSetupError("Missing member Sprite after idle configuration");
    assertSpriteOwner(verified, ownerLabel);
    verifyIdlePolicy(verified, policy);
    if (tracer.enabled) {
      tracer.record("sprite-substrate", name, "substrate.idle-configured", {
        spriteName: name,
        mode: "suspend",
        idleTimeoutMs: policy.idleTimeoutMs,
      });
    }
    return;
  }
  verifyIdlePolicy(sprite, policy);
  if (tracer.enabled) {
    tracer.record("sprite-substrate", name, "substrate.idle-configured", {
      spriteName: name,
      mode: "off",
    });
  }
}

export interface LaunchDispatchGuard {
  readonly signal?: AbortSignal;
  assertLive?(): void;
}

export async function writeLaunch(api: Pick<SpritesApi, "exec">, op: PendingLaunch, guard?: LaunchDispatchGuard): Promise<void> {
  const dir = runnerDirectory(op.owner.memberId);
  const spec = op.spec.scratch === SPRITE_SCRATCH ? { ...op.spec, scratch: SPRITE_TMP } : op.spec;
  async function run(input: SpriteExecInput) {
    guard?.assertLive?.();
    const result = await retrySprite(() => {
      guard?.assertLive?.();
      return api.exec(op.name, guard?.signal ? { ...input, signal: guard.signal } : input);
    }, false, guard?.signal);
    if (result.exitStatus !== 0) throw new SpriteSetupError("Could not write Sprite launch files");
  }
  await run({ user: "root", argv: ["install", "-d", "-m", "0755", "-o", "root", "-g", "root", "/var/lib/infinite-runner"] });
  await run({ user: "root", argv: ["install", "-d", "-m", "0700", dir] });
  await run({ user: "agent", cwd: SPRITE_WORK, argv: ["install", "-d", "-m", "0700", SPRITE_SCRATCH, spec.scratch] });
  if (op.seed.baseCommit !== op.goldenCommit) await run({ user: "agent", cwd: SPRITE_WORK, argv: syncNpmShell() });
  const shell = await retrySprite(() => {
    guard?.assertLive?.();
    return api.exec(op.name, {
      user: "agent", cwd: SPRITE_WORK, argv: ["/usr/bin/test", "-x", SPRITE_SCRIPT_SHELL],
      ...(guard?.signal ? { signal: guard.signal } : {}),
    });
  }, false, guard?.signal);
  if (shell.exitStatus !== 0 && shell.exitStatus !== 1) throw new SpriteSetupError("Could not check the Sprite npm shell");
  const env = { ...spec.env, npm_config_script_shell: shell.exitStatus === 0 ? SPRITE_SCRIPT_SHELL : undefined };
  guard?.assertLive?.();
  await run({
    user: "agent", cwd: SPRITE_WORK,
    argv: ["/bin/sh", "-c", 'umask 077 && cat > "$1.tmp" && mv -f -- "$1.tmp" "$1"', "sh", ".git/infinite-team-context.json"],
    stdin: JSON.stringify(op.context) + "\n",
  });
  guard?.assertLive?.();
  await run({
    user: "root", argv: ["install", "-m", "0600", "/dev/stdin", dir + "/launch.json"],
    stdin: JSON.stringify({ ...spec, env }) + "\n",
  });
}

type StartResult = SpriteStarted | { k: "failed"; reason: string };

function readStarted(text: string): StartResult | undefined {
  for (const line of text.split("\n").slice(0, -1)) {
    if (!line.trim()) continue;
    let value: unknown;
    try { value = JSON.parse(line); } catch { continue; }
    const record = outRecordSchema.safeParse(value);
    if (!record.success) continue;
    if (record.data.k === "started") return record.data;
    if (record.data.k === "x" && record.data.failed === "start") {
      const reason = record.data.error === "Sandbox lockdown failed" ? record.data.error : "Provider start failed";
      return { k: "failed", reason };
    }
  }
  return undefined;
}

export async function probeStarted(
  api: Pick<SpritesApi, "exec">,
  name: string,
  dir: string,
  timeoutMs: number,
  guard?: LaunchDispatchGuard,
): Promise<StartResult | undefined> {
  const deadline = performance.now() + timeoutMs;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = guard?.signal ? AbortSignal.any([timeoutSignal, guard.signal]) : timeoutSignal;
  while (performance.now() < deadline) {
    if (guard?.signal?.aborted) {
      guard.assertLive?.();
      throw new SpriteSetupError("Sprite launch permit was revoked.");
    }
    try {
      const result = await retrySprite(() => api.exec(name, {
        user: "root", argv: ["head", "-c", "65536", dir + "/out.jsonl"],
        maxOutputBytes: 65536, timeoutMs: Math.max(1, Math.min(5000, Math.ceil(deadline - performance.now()))), signal,
      }), false, signal);
      if (!result.exitStatus) {
        const started = readStarted(result.stdout);
        if (started) return started;
      }
    } catch (error) {
      if (guard?.signal?.aborted) {
        guard.assertLive?.();
        throw new SpriteSetupError("Sprite launch permit was revoked.");
      }
      if (signal.aborted) break;
      if (error instanceof SpritesHttpError) throw error;
    }
    try {
      await delay(Math.max(0, Math.min(250, deadline - performance.now())), undefined, { signal });
    } catch {
      if (guard?.signal?.aborted) {
        guard.assertLive?.();
        throw new SpriteSetupError("Sprite launch permit was revoked.");
      }
      break;
    }
  }
  return undefined;
}

export async function startMember(api: SpritesApi, op: PendingLaunch, timeoutMs: number,
  beforeStart?: BeforeStart, guard?: LaunchDispatchGuard): Promise<StartResult | undefined> {
  const dir = runnerDirectory(op.owner.memberId);
  await retrySprite(async () => {
    guard?.assertLive?.();
    if (await api.getService(op.name, MEMBER_SERVICE, guard?.signal)) return;
    guard?.assertLive?.();
    beforeStart?.(op.owner, op.name, op.spec.provider);
    guard?.assertLive?.();
    try {
      await api.putService(op.name, MEMBER_SERVICE, {
        process: { argv: ["/usr/bin/sudo", "-n", "/usr/local/bin/node", RUNNER, "serve", "--dir", dir] },
        restart: "always",
      }, guard?.signal);
    } catch (error) {
      if (guard?.signal?.aborted) {
        guard.assertLive?.();
        throw error;
      }
      if (!await api.getService(op.name, MEMBER_SERVICE, guard?.signal)) throw error;
    }
  }, false, guard?.signal);
  return probeStarted(api, op.name, dir, timeoutMs, guard);
}

export async function runnerFailure(api: SpritesApi, name: string): Promise<string> {
  const logs = await api.serviceLogs(name, MEMBER_SERVICE, { tailBytes: 4096 }).catch(() => undefined);
  const diagnostic = logs?.match(/\b(?:EACCES|ENOENT|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|EADDRINUSE|Cannot find module|Permission denied|Could not start Sprite runner|Provider executable unavailable)\b/i);
  const detail = diagnostic?.[0] ?? (logs === undefined ? "logs unavailable" : logs ? "logs redacted" : "empty logs");
  return "Sprite runner did not report started (" + detail + ")";
}
