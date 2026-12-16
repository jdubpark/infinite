import { execFile, type ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { SpritesApi } from "./types.js";

export type AgyTokenFailure = "sign-in" | "refresh";

export interface AgyTokenAlert {
  cause: AgyTokenFailure;
  detail: string;
  since: string;
}

export interface AgyTokenRefresherOptions {
  command: string[];
  api: Pick<SpritesApi, "setConnectorToken">;
  connectorIds: string[];
  now?: () => number;
}

const killGraceMs = 5_000, closeWaitMs = 8_000, alertAfterFailures = 3, checkMs = 60_000, refreshBeforeMs = 20 * 60_000, maxBackoffMs = 15 * 60_000, commandTimeoutMs = 60_000, maxOutputBytes = 16 * 1024;
const helperOutput = z.object({ access_token: z.string().min(1), expiry: z.iso.datetime({ offset: true }) }).strict();
const alertDetail: Record<AgyTokenFailure, string> = {
  "sign-in": "Antigravity needs a new sign-in on the host: its saved login is missing or Google refused the refresh. Antigravity members do not start in Sprites until the owner signs in to agy on the server again.",
  refresh: "Refreshing the Antigravity access token for Sprites is failing. Antigravity members do not start in Sprites once the current token expires.",
};

export class AgyTokenError extends Error {
  constructor(readonly failure: AgyTokenFailure, message: string) {
    super(message);
    this.name = "AgyTokenError";
  }
}

export class AgyTokenRefresher {
  private readonly now: () => number;
  private expiresAt?: number;
  private failures = 0;
  private retryAt = 0;
  private failingSince?: number;
  private alerted = false;
  private pending?: AgyTokenAlert;
  private lastFailure: AgyTokenFailure = "refresh";
  private helper?: ChildProcess;
  private running?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private closed = false;

  constructor(private readonly options: AgyTokenRefresherOptions) {
    if (!options.command.length) throw new Error("The Antigravity token command is empty");
    if (!options.connectorIds.length) throw new Error("The Antigravity token refresher needs at least one connector");
    this.now = options.now ?? Date.now;
  }

  ready(): boolean {
    return this.expiresAt !== undefined && this.now() < this.expiresAt;
  }

  failing(): boolean {
    return this.failingSince !== undefined;
  }

  alerts(): AgyTokenAlert[] {
    if (!this.closed && this.failingSince !== undefined && !this.alerted && !this.ready()) this.raise(this.lastFailure);
    const alert = this.pending;
    this.pending = undefined;
    return alert ? [alert] : [];
  }

  refreshIfDue(): Promise<void> {
    const at = this.now();
    if (this.closed) return Promise.resolve();
    if (this.failingSince !== undefined && !this.alerted && !this.ready()) this.raise(this.lastFailure);
    if (at < this.retryAt) return Promise.resolve();
    if (this.expiresAt !== undefined && this.expiresAt - at > refreshBeforeMs) return Promise.resolve();
    return this.refresh().catch(() => undefined);
  }

  refresh(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.running ??= this.attempt().finally(() => { this.running = undefined; });
    return this.running;
  }

  start() {
    if (this.timer || this.closed) return;
    void this.refreshIfDue();
    this.timer = setInterval(() => { void this.refreshIfDue(); }, checkMs);
    this.timer.unref();
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (this.helper) stop(this.helper);
    const running = this.running?.catch(() => undefined);
    if (running) await Promise.race([running, delay(closeWaitMs, undefined, { ref: false })]);
  }

  private raise(cause: AgyTokenFailure) {
    this.alerted = true;
    this.pending = { cause, detail: alertDetail[cause], since: new Date(this.failingSince ?? this.now()).toISOString() };
  }

  private async attempt() {
    try {
      const expiresAt = await this.fetchAndPush();
      if (this.closed) return;
      this.expiresAt = expiresAt;
      this.failures = 0;
      this.retryAt = 0;
      this.failingSince = undefined;
      this.alerted = false;
      this.pending = undefined;
    } catch (error) {
      const failure = error instanceof AgyTokenError ? error : new AgyTokenError("refresh", "The Antigravity token refresh failed");
      if (this.closed) throw failure;
      const at = this.now();
      this.lastFailure = failure.failure;
      this.failures += 1;
      this.retryAt = at + Math.min(checkMs * 2 ** (this.failures - 1), maxBackoffMs);
      this.failingSince ??= at;
      if (!this.alerted && (this.failures >= alertAfterFailures || !this.ready())) this.raise(failure.failure);
      throw failure;
    }
  }

  private async fetchAndPush(): Promise<number> {
    const { access_token: token, expiry } = parseHelperOutput(await this.runHelper());
    if (this.closed) throw new AgyTokenError("refresh", "The Antigravity token refresher closed");
    const expiresAt = Date.parse(expiry);
    if (!(expiresAt > this.now())) throw new AgyTokenError("refresh", "agy-access-token returned an expired token");
    const results = await Promise.allSettled(this.options.connectorIds.map(id => this.options.api.setConnectorToken(id, token)));
    const failed = this.options.connectorIds.flatMap((id, index) => {
      const result = results[index];
      if (result.status === "fulfilled") return [];
      const reason = result.reason instanceof Error ? result.reason.message : "unknown error";
      return [`${id} (${reason.split(token).join("[redacted]")})`];
    });
    if (failed.length) throw new AgyTokenError("refresh", `Updating Sprites connector ${failed.join(", ")} failed`);
    return expiresAt;
  }

  private runHelper(): Promise<string> {
    const [file, ...args] = this.options.command;
    return new Promise((resolve, reject) => {
      let timedOut = false;
      const child = execFile(file, args, { maxBuffer: maxOutputBytes, encoding: "utf8", windowsHide: true }, (error, stdout) => {
        clearTimeout(timer);
        if (this.helper === child) this.helper = undefined;
        if (!error && !timedOut) return resolve(stdout);
        if (error?.code === 3 && !timedOut) return reject(new AgyTokenError("sign-in", "agy-access-token reports that Antigravity needs a new sign-in"));
        const why = timedOut ? "timed out" : error?.killed ? "printed too much or was stopped" : `failed (${error?.code ?? error?.signal ?? "unknown"})`;
        reject(new AgyTokenError("refresh", `agy-access-token ${why}`));
      });
      const timer = setTimeout(() => { timedOut = true; stop(child); }, commandTimeoutMs);
      timer.unref();
      this.helper = child;
    });
  }
}

function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }, killGraceMs).unref();
}

function parseHelperOutput(stdout: string) {
  const line = stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout;
  let value: unknown;
  try {
    value = line.includes("\n") ? undefined : JSON.parse(line);
  } catch {
    value = undefined;
  }
  const parsed = helperOutput.safeParse(value);
  if (!parsed.success) throw new AgyTokenError("refresh", "agy-access-token printed an unexpected result");
  return parsed.data;
}
