import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat } from "node:fs/promises";
import { dirname } from "node:path";
import { openReviewThread } from "./codex-thread.js";
import type { SpritesConfig } from "./config.js";

export type CodexReviewerConfig = NonNullable<SpritesConfig["codexReviewer"]>;
const wrapper = "/usr/local/libexec/infinite/codex-reviewer";
const binary = "/opt/infinite-codex-reviewer/bin/codex";
const shipped = "09842f5e43628d228cf501fbefca261b5daaadc24781166c3f04bfcd0f19253e";

async function check(path: string, expected?: string) {
  for (let current = path; ; current = dirname(current)) {
    const stat = await lstat(current);
    if (stat.uid !== 0 || stat.mode & 0o022 || (current === path ? !stat.isFile() || !(stat.mode & 1) : !stat.isDirectory()))
      throw new Error("Untrusted Codex reviewer installation");
    if (current === "/") break;
  }
  if (expected) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    if (hash.digest("hex") !== expected) throw new Error("Codex reviewer installation changed");
  }
}

export async function startCodexReviewer(config: CodexReviewerConfig): ReturnType<typeof openReviewThread> {
  await Promise.all([check("/usr/bin/sudo"), check(wrapper, shipped), check(binary, config.binarySha256)]);
  const child = spawn("/usr/bin/sudo", ["-n", "-H", "-u", "infinite-codex-reviewer", "--", wrapper], {
    cwd: "/", env: { PATH: "/usr/bin:/bin" }, stdio: ["pipe", "pipe", "pipe"],
  });
  try { return await openReviewThread(child, config.accountSha256); }
  catch (error) {
    if (child.exitCode === 75) throw new ReviewerBusy();
    throw error;
  }
}

class ReviewerBusy extends Error {}

export class CodexReviewer {
  private verified?: { id: string; until: number; settings: string };
  private timer?: NodeJS.Timeout;
  private closed = false;

  constructor(private readonly config: CodexReviewerConfig) {}

  ready() {
    return !!this.verified?.id && this.verified.until > performance.now() && this.verified.settings === JSON.stringify(this.config);
  }

  async start() {
    const settings = JSON.stringify(this.config);
    let retry = 240_000;
    try {
      const thread = await startCodexReviewer(this.config);
      thread.close();
      if (!this.closed) this.verified = { id: thread.id, until: performance.now() + 300_000, settings };
    } catch (error) {
      if (!(error instanceof ReviewerBusy)) this.verified = undefined;
      retry = 15_000;
    }
    if (!this.closed) this.timer = setTimeout(() => void this.start(), retry).unref();
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.verified = undefined;
  }
}
