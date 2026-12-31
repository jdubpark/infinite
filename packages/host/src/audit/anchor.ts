import { spawn } from "node:child_process";
import { canonicalJson, verifyCheckpointSignature, type SignedCheckpoint } from "@infinite/remote";
import { signedCheckpointSchema } from "./types.js";

export type AnchorPutResult =
  | { ok: true; receipt?: string }
  | { ok: false; reason: string };

export type AnchorLatestResult =
  | { ok: true; checkpoint?: SignedCheckpoint }
  | { ok: false; reason: string };

export interface AuditAnchor {
  put(signed: SignedCheckpoint): Promise<AnchorPutResult>;
  latest(): Promise<AnchorLatestResult>;
}

export type ChildProcessAnchorOptions = {
  command: string[];
  timeoutMs?: number;
  pathEnv?: string;
};

const MAX_OUTPUT_BYTES = 1024 * 1024;

function runAnchorCommand(
  command: readonly string[],
  subcommand: "put" | "latest",
  stdinText: string | undefined,
  timeoutMs: number,
  pathEnv: string,
): Promise<{ ok: true; stdout: string } | { ok: false; reason: string }> {
  return new Promise(resolve => {
    const [exe, ...baseArgs] = command;
    if (!exe) {
      resolve({ ok: false, reason: "missing-command" });
      return;
    }
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: { ok: true; stdout: string } | { ok: false; reason: string }) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    let child;
    try {
      child = spawn(exe, [...baseArgs, subcommand], {
        shell: false,
        env: { PATH: pathEnv },
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      finish({ ok: false, reason: error instanceof Error ? error.message : "spawn-failed" });
      return;
    }
    timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      finish({ ok: false, reason: "timeout" });
    }, timeoutMs);
    timer.unref();

    const chunks: Buffer[] = [];
    let bytes = 0;
    let overflow = false;
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT_BYTES) {
        overflow = true;
        try { child.kill("SIGKILL"); } catch {}
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on("data", () => {});
    child.on("error", error => finish({ ok: false, reason: error.message }));
    child.on("close", (code, signal) => {
      if (overflow) {
        finish({ ok: false, reason: "output-too-large" });
        return;
      }
      if (code === 0 && signal === null) {
        finish({ ok: true, stdout: Buffer.concat(chunks).toString("utf8") });
        return;
      }
      finish({ ok: false, reason: signal ? `signal-${signal}` : `exit-${code}` });
    });
    child.stdin.on("error", () => {});
    if (stdinText !== undefined) child.stdin.end(stdinText, "utf8");
    else child.stdin.end();
  });
}

export class ChildProcessAuditAnchor implements AuditAnchor {
  private readonly command: string[];
  private readonly timeoutMs: number;
  private readonly pathEnv: string;

  constructor(options: ChildProcessAnchorOptions) {
    if (!options.command || options.command.length === 0) {
      throw new TypeError("Audit anchor requires a command");
    }
    this.command = [...options.command];
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.pathEnv = options.pathEnv ?? process.env.PATH ?? "/usr/bin:/bin";
  }

  async put(signed: SignedCheckpoint): Promise<AnchorPutResult> {
    const payload = canonicalJson(signed);
    const result = await runAnchorCommand(this.command, "put", payload, this.timeoutMs, this.pathEnv);
    if (!result.ok) return result;
    const receipt = result.stdout.trim();
    return receipt.length > 0 ? { ok: true, receipt: receipt.slice(0, 1024) } : { ok: true };
  }

  async latest(): Promise<AnchorLatestResult> {
    const result = await runAnchorCommand(this.command, "latest", undefined, this.timeoutMs, this.pathEnv);
    if (!result.ok) return result;
    const text = result.stdout.trim();
    if (text.length === 0) return { ok: true };
    try {
      const parsed = signedCheckpointSchema.safeParse(JSON.parse(text));
      if (!parsed.success || !verifyCheckpointSignature(parsed.data)) {
        return { ok: false, reason: "invalid-checkpoint" };
      }
      return { ok: true, checkpoint: parsed.data };
    } catch {
      return { ok: false, reason: "invalid-json" };
    }
  }
}
