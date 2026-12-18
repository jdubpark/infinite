import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import {
  RelayLoss,
  RelayRefusal,
  startStdioRelay,
  type RelayChannel,
  type RelayMessage,
  type StdioRelay,
  type StdioSession,
} from "../cloud-executor.js";
import { pathWithinRoots, STARTUP_DISCOVERY_METHODS } from "../codex-environment-store.js";
import { HttpSpritesApi } from "./api.js";
import { lockMember, memberCommands, SpriteLockdownError } from "./guest-boot.js";
import { checkCredentials } from "./guest-input.js";
import { CODEX_EXEC_ARGV, SPRITE_CODEX, SPRITE_HOME, SPRITE_PATH, SPRITE_TMP, SPRITE_WORK } from "./launch-spec.js";
import { SpriteLedger } from "./ledger.js";
import { LockdownStops } from "./lockdown-stops.js";
import { SPRITE_SCRATCH } from "./member-types.js";
import type { SpriteExecSession } from "./types.js";

export const SPRITE_CODEX_ROOTS: readonly string[] = [SPRITE_WORK, SPRITE_SCRATCH];
export const CODEX_EXEC_ENV: Readonly<Record<string, string>> = {
  PATH: SPRITE_PATH, HOME: SPRITE_HOME, USER: "agent", LOGNAME: "agent", TMPDIR: SPRITE_TMP, LANG: "C.UTF-8",
};
export const CODEX_EXEC_REASONS = {
  lockdown: "The Sprite lockdown check failed, so the Codex tool call was not sent to the Sprite.",
  watchdog: "A periodic Sprite lockdown check failed while Codex tools were running.",
  assignment: "The host ledger no longer assigns this Sprite to the team member, so Codex tools were stopped.",
  version: "The Sprite's Codex version does not match the host's version. No tool call was sent to the Sprite.",
};

export interface SpriteCodexExecutor {
  environment: { environmentId: string; url: string; token: string; cwd: string; roots: string[]; filesystem: "remote" };
  lost: Promise<string>;
  lostReason(): string | undefined;
  fail(reason: string): void;
  verifyVersion(hostVersion: string | undefined): Promise<void>;
  close(): Promise<void>;
}

export interface SpriteCodexExecutorOptions {
  bootstrap: { name: string; token: string; apiUrl: string; apiVersion: string };
  owner: { stateDir: string; key: Buffer; runId: string; memberId: string };
  environmentId?: string;
  secrets?: () => Iterable<string>;
}

const WATCHDOG_TICK_MS = 1000;
const WATCHDOG_IDLE_MS = 5000;
const SECRET_MIN_LENGTH = 8;
const MAX_TRACKED_IDS = 1024;
const FREE_METHODS = new Set(["initialize", "initialized", "environment/info", "environment/status"]);
const KEPT_ENV = new Set([
  "TERM", "COLORTERM", "NO_COLOR", "FORCE_COLOR", "CLICOLOR", "LANG", "LC_ALL", "LC_CTYPE", "LC_MESSAGES",
  "PAGER", "GIT_PAGER", "CI", "CODEX_SANDBOX", "CODEX_SANDBOX_NETWORK_DISABLED",
]);
const VERSION_OUTPUT = /^codex-cli\s+(\S+)\s*$/;

interface ChannelIds { known: Set<string>; requests: Set<string | number> }

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function processIds(params: unknown): string[] {
  const values = object(params);
  return [values?.processId, values?.handleId].filter((value): value is string => typeof value === "string");
}

function sanitizedStart(message: RelayMessage): RelayMessage {
  const params = object(message.params);
  if (!params || params.env === undefined) return message;
  const env = object(params.env);
  if (!env) throw new RelayRefusal("The process environment must be an object of strings.");
  const kept: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string" || key.includes("\0") || value.includes("\0"))
      throw new RelayRefusal("The process environment must be an object of strings.");
    if (KEPT_ENV.has(key)) kept[key] = value;
  }
  return { ...message, params: { ...params, env: { ...kept, ...CODEX_EXEC_ENV } } };
}

function confinedPath(message: RelayMessage): boolean {
  if (typeof message.method !== "string" || !STARTUP_DISCOVERY_METHODS.has(message.method)) return false;
  const path = object(message.params)?.path;
  if (typeof path !== "string" || !path || path.includes("\0") || path.startsWith("file:")) return false;
  return pathWithinRoots(posix.resolve(SPRITE_WORK, path), [...SPRITE_CODEX_ROOTS]);
}

export async function startSpriteCodexExecutor(options: SpriteCodexExecutorOptions): Promise<SpriteCodexExecutor> {
  const { bootstrap, owner } = options;
  const { name } = bootstrap;
  const api = new HttpSpritesApi(bootstrap, bootstrap.token);
  const stops = new LockdownStops(owner.stateDir, owner.key);
  const environmentId = options.environmentId ?? "infinite-sprite-" + randomUUID();

  const assigned = () => {
    let record: ReturnType<typeof SpriteLedger.lookup>;
    try { record = SpriteLedger.lookup(owner.stateDir, owner.key, name); } catch { record = undefined; }
    if (record?.state !== "live" || record.owner.kind !== "team-member" ||
        record.owner.runId !== owner.runId || record.owner.memberId !== owner.memberId)
      return undefined;
    return record;
  };
  const stopping = () => {
    try { return stops.pending(name); } catch { return true; }
  };
  const goldenUser = (source: string | undefined) => {
    try { return source ? SpriteLedger.lookup(owner.stateDir, owner.key, source)?.golden?.user : undefined; } catch { return undefined; }
  };

  const first = assigned();
  if (!first) throw new Error(CODEX_EXEC_REASONS.assignment);
  const user = goldenUser(first.source);
  const commands = memberCommands(api, name, user, stopping);

  const requestStop = (error: unknown) => {
    if (!(error instanceof SpriteLockdownError) || error.notFound) return;
    try { if (!stops.pending(name)) stops.request(name); } catch { }
  };
  const assignment = () => {
    const record = assigned();
    if (!record || record.source !== first.source) throw new RelayLoss(CODEX_EXEC_REASONS.assignment);
  };

  const closing = new AbortController();
  let lastCheck = 0, running = false, waiting: { resolve(): void; reject(error: unknown): void }[] = [];

  async function check() {
    assignment();
    if (stopping()) throw new RelayLoss(CODEX_EXEC_REASONS.lockdown);
    try {
      await lockMember(api, name, user, closing.signal);
    } catch (error) {
      requestStop(error);
      throw new RelayLoss(CODEX_EXEC_REASONS.lockdown);
    }
    assignment();
    if (stopping()) throw new RelayLoss(CODEX_EXEC_REASONS.lockdown);
  }

  function pump() {
    if (running || !waiting.length) return;
    const batch = waiting;
    waiting = [];
    running = true;
    lastCheck = Date.now();
    check().then(
      () => { for (const item of batch) item.resolve(); },
      error => { for (const item of batch) item.reject(error); },
    ).finally(() => { running = false; pump(); });
  }

  const freshCheck = () => new Promise<void>((resolve, reject) => {
    waiting.push({ resolve, reject });
    pump();
  });

  const channels = new WeakMap<RelayChannel, ChannelIds>();
  const idsOf = (channel: RelayChannel) => {
    let ids = channels.get(channel);
    if (!ids) channels.set(channel, ids = { known: new Set(), requests: new Set() });
    return ids;
  };
  const remember = (ids: ChannelIds, values: string[]) => {
    for (const value of values) if (ids.known.size < MAX_TRACKED_IDS) ids.known.add(value);
  };

  let relay!: StdioRelay;
  let sessions = 0;
  const refuseSecrets = (message: RelayMessage) => {
    const text = JSON.stringify(message);
    const secrets = [relay.token, bootstrap.token, ...(options.secrets?.() ?? [])]
      .filter(value => typeof value === "string" && value.length >= SECRET_MIN_LENGTH);
    if (secrets.some(secret => text.includes(secret))) throw new RelayRefusal("This request carried a credential.");
  };

  const admit = async (message: RelayMessage, channel: RelayChannel): Promise<RelayMessage> => {
    refuseSecrets(message);
    if (channel.confined) {
      if (!confinedPath(message)) throw new RelayRefusal("Startup discovery is limited to the Sprite workspace.");
      await freshCheck();
      return message;
    }
    const method = message.method;
    if (typeof method !== "string" || FREE_METHODS.has(method)) return message;
    const request = method === "process/start" ? sanitizedStart(message) : message;
    const ids = idsOf(channel);
    const params = object(request.params);
    const continuing = method !== "process/start" && params?.path === undefined &&
      processIds(params).some(value => ids.known.has(value));
    if (!continuing) {
      await freshCheck();
      remember(ids, processIds(params));
      if (request.id !== undefined && request.id !== null && ids.requests.size < MAX_TRACKED_IDS) ids.requests.add(request.id);
    }
    return request;
  };

  const observe = (message: RelayMessage, channel: RelayChannel) => {
    if (message.method !== undefined || message.id === undefined || message.id === null) return;
    const ids = channels.get(channel);
    if (!ids?.requests.delete(message.id)) return;
    remember(ids, processIds(message.result));
  };

  const open = async (signal: AbortSignal): Promise<StdioSession> => {
    if (!assigned()) throw new RelayLoss(CODEX_EXEC_REASONS.assignment);
    const argv = [...CODEX_EXEC_ARGV], env = { ...CODEX_EXEC_ENV };
    checkCredentials({ argv, env });
    let exec: SpriteExecSession;
    try {
      exec = await commands.openExec(name, { tty: false, user: "agent", cwd: SPRITE_WORK, env, argv, signal });
    } catch (error) {
      if (error instanceof SpriteLockdownError) {
        requestStop(error);
        throw new RelayLoss(CODEX_EXEC_REASONS.lockdown);
      }
      throw error;
    }
    lastCheck = Date.now();
    sessions++;
    const exit = exec.exit;
    const settled = () => { sessions--; };
    exit.then(settled, settled);
    return {
      stdin: exec.stdin, stdout: exec.stdout, stderr: exec.stderr, exit,
      kill: () => { exec.stdin.destroy(); void exec.kill("KILL").catch(() => {}); },
    };
  };

  relay = await startStdioRelay({ open, admit, observe });

  const timer = setInterval(() => {
    if (sessions <= 0 || running || waiting.length || relay.lostReason() !== undefined) return;
    if (Date.now() - lastCheck < WATCHDOG_IDLE_MS) return;
    waiting.push({ resolve() {}, reject: () => relay.fail(CODEX_EXEC_REASONS.watchdog) });
    pump();
  }, WATCHDOG_TICK_MS);
  timer.unref();

  let version: Promise<string> | undefined;
  const probe = async () => {
    const result = await commands.exec(name, {
      argv: [SPRITE_CODEX, "--version"], user: "agent", cwd: SPRITE_WORK, env: { ...CODEX_EXEC_ENV },
      timeoutMs: 30_000, signal: closing.signal,
    });
    const found = VERSION_OUTPUT.exec(result.stdout.trim())?.[1];
    if (result.exitStatus !== 0 || !found) throw new Error("The Sprite did not report a Codex version.");
    return found;
  };

  return {
    environment: {
      environmentId, url: relay.url, token: relay.token, cwd: SPRITE_WORK, roots: [...SPRITE_CODEX_ROOTS], filesystem: "remote",
    },
    lost: relay.lost,
    lostReason: () => relay.lostReason(),
    fail: reason => relay.fail(reason),
    async verifyVersion(hostVersion) {
      let matches = false;
      try {
        if (hostVersion) {
          version ??= probe().catch(error => { version = undefined; throw error; });
          matches = await version === hostVersion;
        }
      } catch (error) {
        requestStop(error);
      }
      if (matches) return;
      relay.fail(CODEX_EXEC_REASONS.version);
      throw new Error(CODEX_EXEC_REASONS.version);
    },
    async close() {
      clearInterval(timer);
      closing.abort();
      await relay.close();
    },
  };
}
