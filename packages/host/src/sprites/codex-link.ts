import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { replyDeadline } from "../deadline.js";
import { assignmentEnvironment } from "../launch.js";
import { submitTeamReport } from "../team-report-client.js";
import type { TeamAssignment } from "../team-types.js";
import type { Event } from "../types.js";
import type { openReviewThread } from "./codex-thread.js";
import { viewerArgs } from "./codex-viewer-protocol.js";
import { checkCredentials } from "./guest-input.js";
import { JsonLines } from "./link-protocol.js";

type StartThread = (signal: AbortSignal, progress: (text: string) => void) => ReturnType<typeof openReviewThread>;
type ReadResult = { text: string; next: number | null };
type Evidence = {
  hooks: { url: string; token: string };
  append(type: Event["type"], data: Event["data"]): Event;
};
type Channel = { write(data: string): void; progress(text: string): void; stop(): void };

const output = z.strictObject({ id: z.uuid(), text: z.string().max(32_768), next: z.int().positive().nullable() });
const missing = z.strictObject({ id: z.uuid(), error: z.literal(true) });

export class CodexReviewLink {
  private readonly lines = new JsonLines();
  private started = false;
  private readonly controller = new AbortController();
  private pending?: { id: string; resolve(value?: ReadResult): void };
  private deadline?: NodeJS.Timeout;
  private confirmed = false;

  constructor(private readonly startThread: StartThread, private readonly team: TeamAssignment, private readonly pins: string[],
    private readonly prompt: string, private readonly evidence: Evidence) {}

  get completed() { return this.confirmed; }

  connect(stop: () => void) {
    this.deadline = replyDeadline(30_000, () => { if (!this.started) stop(); });
  }

  close() {
    this.controller.abort();
    clearTimeout(this.deadline);
    this.pending?.resolve();
    this.pending = undefined;
  }

  receive(bytes: Buffer, channel: Channel) {
    if (this.controller.signal.aborted) return;
    try {
      for (const frame of this.lines.push(bytes)) {
        clearTimeout(this.deadline);
        if (!this.started) {
          const ready = z.strictObject({ pins: viewerArgs }).parse(frame);
          if (!isDeepStrictEqual(this.pins, ready.pins)) throw new Error("Unexpected Sprite checkout");
          this.started = true;
          void this.review(channel).catch(() => {
            if (this.controller.signal.aborted) return;
            this.close();
            channel.stop();
          });
          continue;
        }
        const result = z.union([output, missing]).parse(frame);
        if (!this.pending || result.id !== this.pending.id) throw new Error("Unexpected Sprite response");
        checkCredentials(result);
        this.pending.resolve("text" in result ? { text: result.text, next: result.next } : undefined);
        this.pending = undefined;
      }
    } catch { channel.stop(); }
  }

  private async review(channel: Channel) {
    const { evidence, team } = this;
    const { signal } = this.controller;
    const thread = await this.startThread(signal, channel.progress);
    signal.throwIfAborted();
    const nativeId = thread.id;
    await thread.run(this.prompt, {
      started: turnId => {
        evidence.append("lifecycle", { nativeId, turnId, provider: "codex", isolatedDynamicTools: true });
        channel.progress("Codex started the isolated review.");
      },
      inspect: args => new Promise(resolve => {
        if (signal.aborted || this.pending) throw new Error("Unavailable Sprite viewer");
        const id = randomUUID();
        this.pending = { id, resolve };
        this.deadline = replyDeadline(20_000, () => { if (this.pending?.id === id) channel.stop(); });
        channel.progress("Inspecting " + args.op + ".");
        channel.write(JSON.stringify({ id, args }) + "\n");
      }),
      limited: () => { evidence.append("signal", { kind: "provider-limit", provider: "codex", source: "protocol",
        limit: "usage", confidence: "corroborated", message: "Codex reported usageLimitExceeded" }); },
      usage: record => { evidence.append("usage", { ...record }); },
      completed: async (turnId, report) => {
        if (signal.aborted || this.pending || !["question", "blocked", team.role === "reviewer" ? "review" : "intent-check"].includes(report.kind))
          throw new Error("Invalid isolated report");
        checkCredentials(report);
        evidence.append("lifecycle", { nativeId, turnId, provider: "codex", turnCompleted: true });
        const delivered = await submitTeamReport(report, {
          ...assignmentEnvironment(team, "codex"), INFINITE_HOOK_URL: evidence.hooks.url, INFINITE_HOOK_TOKEN: evidence.hooks.token,
        });
        this.confirmed = true;
        evidence.append("lifecycle", { nativeId, turnId, reportRequestId: delivered.requestId });
        channel.progress("The host recorded the report.");
        channel.write('{"done":true}\n');
      },
    });
  }
}
