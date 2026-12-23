import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat } from "node:fs/promises";
import { dirname } from "node:path";
import { openReviewThread } from "./codex-thread.js";
import type { SpritesConfig } from "./config.js";

export type CodexReviewerConfig = NonNullable<SpritesConfig["codexReviewer"]>;
const binary = "/opt/infinite-codex-reviewer/bin/codex";
const shipped = "4c8bd556139aae3afaec826a8309fda59e89ffb78a13795093a9284dcd2943f2";

async function check(signal: AbortSignal, path: string, expected?: string) {
  for (let current = path; ; current = dirname(current)) {
    const stat = await lstat(current);
    if (stat.uid !== 0 || stat.mode & 0o022 || (current === path ? !stat.isFile() || !(stat.mode & 1) : !stat.isDirectory()))
      throw new Error("Untrusted Codex reviewer installation");
    if (current === "/") break;
  }
  if (expected) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
    if (hash.digest("hex") !== expected) throw new Error("Codex reviewer installation changed");
  }
}

const maxWait = 31 * 60_000;
class ReviewerBusy extends Error {}

export async function startCodexReviewer(config: CodexReviewerConfig, signal: AbortSignal,
  progress: "probe" | ((text: string) => void)): ReturnType<typeof openReviewThread> {
  const { binarySha256, accountSha256 } = config;
  const wrapper = config.wrapper === "standalone"
    ? "/usr/local/libexec/infinite-codex-reviewer" : "/usr/local/libexec/infinite/codex-reviewer";
  const verify = () => Promise.all([
    check(signal, "/usr/bin/sudo"), check(signal, wrapper, shipped), check(signal, binary, binarySha256),
  ]);
  await verify();
  signal.throwIfAborted();
  const child = spawn("/usr/bin/sudo", ["-n", "-H", "-u", "infinite-codex-reviewer", "--", wrapper], {
    cwd: "/", env: { PATH: "/usr/bin:/bin" }, stdio: ["pipe", "pipe", "pipe"],
  });
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    child.stdin.destroy();
    child.stdout.destroy();
    child.kill("SIGTERM");
  };
  signal.addEventListener("abort", stop, { once: true });
  child.on("error", stop);
  child.stdin.on("error", stop);
  child.stderr.resume();
  const start = performance.now();
  let lastUpdate: number | undefined, locked = false;
  let deadline = setTimeout(stop, 15_000);
  try {
    for await (const frame of child.stdout.iterator({ destroyOnReturn: false })) {
      const now = performance.now(), left = maxWait - (now - start);
      if (left <= 0 || frame.length !== 1) break;
      if (frame.toString() === "L") {
        locked = true;
        break;
      }
      if (frame.toString() !== "B") break;
      if (progress === "probe") throw new ReviewerBusy();
      if (lastUpdate === undefined || now - lastUpdate >= 180_000) {
        const minutes = Math.floor((now - start) / 60_000);
        progress(minutes ? `The dedicated Codex login has been busy for ${minutes} minutes.` : "Waiting for the dedicated Codex login.");
        lastUpdate = now;
      }
      clearTimeout(deadline);
      deadline = setTimeout(stop, Math.min(left, 20_000));
      child.stdin.write("wait\n");
    }
    if (locked && lastUpdate !== undefined) await verify();
    signal.throwIfAborted();
    if (!locked || child.stdout.destroyed || performance.now() - start >= maxWait)
      throw new Error("The dedicated Codex login is unavailable");
    child.stdin.write("start\n");
    return openReviewThread(child, accountSha256, signal);
  } catch (error) {
    stop();
    throw error;
  } finally {
    clearTimeout(deadline);
    signal.removeEventListener("abort", stop);
    if (!stopped) {
      child.off("error", stop);
      child.stdin.off("error", stop);
    }
  }
}

export class CodexReviewer {
  private verified?: { until: number; hardLimit: number; settings: string };
  private timer?: NodeJS.Timeout;
  private readonly controller = new AbortController();

  constructor(private readonly config: CodexReviewerConfig) {}

  ready() {
    return !!this.verified && this.verified.until > performance.now() && this.verified.settings === JSON.stringify(this.config);
  }

  async start() {
    const { signal } = this.controller;
    if (signal.aborted) return;
    clearTimeout(this.timer);
    const settings = JSON.stringify(this.config);
    let retry = 240_000;
    try {
      const thread = await startCodexReviewer(this.config, signal, "probe");
      thread.close();
      const until = performance.now() + 300_000;
      if (!signal.aborted) this.verified = { until, hardLimit: until + maxWait, settings };
    } catch (error) {
      if (error instanceof ReviewerBusy && this.verified && this.ready() && settings === this.verified.settings) {
        this.verified.until = Math.min(this.verified.hardLimit, performance.now() + 120_000);
        retry = 60_000;
      } else {
        this.verified = undefined;
        retry = 15_000;
      }
    }
    if (!signal.aborted) this.timer = setTimeout(() => void this.start(), retry).unref();
  }

  close() {
    this.controller.abort();
    clearTimeout(this.timer);
    this.verified = undefined;
  }
}
