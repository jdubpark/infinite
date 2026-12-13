import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Manager } from "../../packages/host/src/manager.js";
import { HttpSpritesApi } from "../../packages/host/src/sprites/api.js";
import { SpriteBudget } from "../../packages/host/src/sprites/budget.js";
import { SpriteLaunches, type LaunchOptions } from "../../packages/host/src/sprites/launch-operation.js";
import { SpriteLaunchStore } from "../../packages/host/src/sprites/launch-store.js";
import { SpriteLedger, spriteOwnerLabel } from "../../packages/host/src/sprites/ledger.js";
import { MemberPlans } from "../../packages/host/src/sprites/member-source.js";
import { SpritesService, type SpriteHost } from "../../packages/host/src/sprites/service.js";
import { SpriteWorkerRecovery } from "../../packages/host/src/sprites/worker-resume.js";
import { TeamService } from "../../packages/host/src/teams.js";
import type { Config, WorkerState } from "../../packages/host/src/types.js";

const entry = fileURLToPath(import.meta.url);

export function recoveryManager(config: Config, key: Buffer, token: string) {
  const settings = config.sprites;
  assert.ok(settings);
  const api = new HttpSpritesApi(settings, token);
  const ledger = new SpriteLedger(config.stateDir, key, settings.namePrefix);
  const host: SpriteHost = {
    api, ledger, gate: new SpriteBudget(settings, ledger, api), ownerLabel: spriteOwnerLabel(key),
    launches: { recovered: true, active: new Set() },
  };
  const launchOptions: LaunchOptions = {};
  const sprites: SpritesService = Object.assign(Object.create(SpritesService.prototype) as SpritesService, host, {
    config: settings, launchOptions,
    operations: new SpriteLaunches(host, new SpriteLaunchStore(config.stateDir, key), launchOptions),
    plans: new MemberPlans(config.stateDir, key),
  });
  return { manager: new Manager(config, key, undefined, { sprites }), sprites };
}

type Startup = boolean | "observeStarts";
type Request =
  | { op: "open"; config: Config; key: string; token: string; startup: Startup }
  | { op: "contend"; id: string }
  | { op: "detect"; id: string }
  | { op: "state"; id: string };

type Reply = { ok: true; value: unknown } | { ok: false; error: string };

export async function openRecoveryHost(config: Config, key: Buffer, token: string, startup: Startup = false) {
  const child = fork(entry, [], { execArgv: ["--import", import.meta.resolve("tsx")], stdio: ["ignore", "ignore", "pipe", "ipc"] });
  let diagnostics = "";
  child.stderr?.on("data", data => { diagnostics += data; });
  const stopped = new AbortController();
  const ended = once(child, "exit").finally(() => stopped.abort());
  async function request<T>(message: Request): Promise<T> {
    const waiting = once(child, "message", { signal: AbortSignal.any([stopped.signal, AbortSignal.timeout(25_000)]) });
    child.send(message);
    const [reply] = await waiting.catch(error => { throw new Error(diagnostics || String(error)); }) as [Reply];
    assert.ok(reply.ok, !reply.ok ? reply.error : undefined);
    return reply.value as T;
  }
  async function stop() {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await ended;
  }
  try {
    await request({ op: "open", config, key: key.toString("base64"), token, startup });
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    stop,
    contend: (id: string) => request<string[]>({ op: "contend", id }),
    detect: (id: string) => request<void>({ op: "detect", id }),
    state: (id: string) => request<WorkerState>({ op: "state", id }),
  };
}

if (process.send && process.argv[1] && resolve(process.argv[1]) === entry) {
  let manager: Manager;
  let recovery: SpriteWorkerRecovery | undefined;
  const starts: string[] = [];
  process.on("message", async (request: Request) => {
    try {
      let value: unknown;
      if (request.op === "open") {
        const { config, token } = request;
        const key = Buffer.from(request.key, "base64");
        const opened = recoveryManager(config, key, token);
        manager = opened.manager;
        if (request.startup === "observeStarts") manager.useSpriteWorkers = host => {
          recovery = new SpriteWorkerRecovery(host, opened.sprites, async ({ session }) => { starts.push(session.id); });
        };
        new TeamService(config, key, manager, (_project, start) => start(), undefined, undefined, { sprites: opened.sprites });
        if (request.startup === true) await manager.list();
      } else if (request.op === "contend") {
        assert.ok(recovery);
        const attempt = recovery.detect(request.id, await manager.state(request.id));
        assert.ok(attempt);
        await attempt;
        value = starts;
      } else if (request.op === "detect") {
        await Promise.all([manager.state(request.id), manager.list()]);
      } else {
        value = await manager.state(request.id, true);
      }
      process.send?.({ ok: true, value } satisfies Reply);
    } catch (error) {
      process.send?.({ ok: false, error: String(error) } satisfies Reply);
    }
  });
}
