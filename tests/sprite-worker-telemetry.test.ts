import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { initialAttention } from "@infinite/attention";
import { SpriteWorkerTelemetry } from "../packages/host/src/sprites/worker-telemetry.js";
import { TranscriptWatch } from "../packages/host/src/transcript-watch.js";
import type { Event, Session, WorkerState } from "../packages/host/src/types.js";
import { Journal, readEvents } from "../packages/host/src/vault.js";
import { WorkerProviderTelemetry } from "../packages/host/src/worker-provider-telemetry.js";
import { WorkerLimitWatch } from "../packages/host/src/worker-screen-activity.js";

const line = (value: unknown) => JSON.stringify(value) + "\n";

function recording(t: TestContext, provider: "antigravity" | "claude") {
  const directory = mkdtempSync(join(tmpdir(), "sprite-telemetry-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const key = randomBytes(32);
  const session: Session = {
    id: randomUUID(), provider, title: "Worker recovery", projectId: "project", cwd: directory,
    createdAt: new Date().toISOString(), status: "running", contextVersion: 1, context: "", initialPrompt: "Work",
    team: { runId: randomUUID(), memberId: randomUUID(), revision: 1, role: "implementer" },
  };
  const events = () => readEvents(directory, key, session.id).events;
  function open() {
    const journal = new Journal(directory, key, session.id);
    const restored = journal.seq > 0 ? new SpriteWorkerTelemetry(session) : undefined;
    if (restored) for (const event of events()) restored.observe(event);
    const state: WorkerState = { attention: initialAttention(session.createdAt, true), screen: "", status: "running", seq: journal.seq };
    const append = (type: Event["type"], data: Event["data"]) => journal.append(type, data);
    const transcriptWatch = new TranscriptWatch({ provider, restored, onUsage: usage => append("usage", { ...usage }) });
    const telemetry = new WorkerProviderTelemetry({
      session, transcriptWatch, restored, append, state: () => state, persist() {},
      limitTracker: new WorkerLimitWatch(provider, 1000, (signal, source) => append("signal", { ...signal, source })),
      record: (signal, source) => append("signal", { ...signal, source }),
    });
    return {
      output(text: string) { telemetry.output(text); append("output", { text }); },
      post(text: string) {
        telemetry.ready("Stop");
        const transcript = { path: "session.jsonl", provider: "claude" as const };
        const start = transcriptWatch.hook({ transcript, subagent: false, turnEnd: true });
        assert.ok(start);
        const reply = transcriptWatch.post({ path: start.path, drain: start.drain, offset: start.after, text });
        assert.ok(reply);
        for (const message of reply.messages) append("message", { ...message });
        return reply.after;
      },
      finish() { telemetry.finish(); },
    };
  }
  return { events, open };
}

test("Sprite recovery keeps a split Antigravity step and usage totals", t => {
  const { events, open } = recording(t, "antigravity");
  const id = randomUUID();
  const usage = (n: number) => ({ input_tokens: n, output_tokens: 2 * n, thinking_tokens: n, cache_read_tokens: 0, total_tokens: 3 * n });
  const step = (n: number) => line({ event: "step_update", step_update: {
    conversation_id: id, step_index: n, state: "DONE", usage: usage(n),
  } });
  const second = step(2);
  open().output(line({ event: "init", conversation_id: id }) + step(1) + second.slice(0, 32));
  const before = events();
  const resumed = open();
  assert.deepEqual(events(), before);
  resumed.output(second.slice(32) + step(1) + line({ event: "result", result: { conversation_id: id, status: "SUCCESS", usage: usage(3) } }));
  resumed.finish();
  assert.deepEqual(events().filter(event => event.type === "usage").map(event => event.data.messageId), [id + ":1", id + ":2"]);
  assert.equal(events().find(event => event.type === "usage-coverage")?.data.coverage, "complete");
});

test("a resumed Antigravity worker detects a provider limit from the original conversation", t => {
  const { events, open } = recording(t, "antigravity");
  const id = randomUUID();
  open().output(line({ event: "init", conversation_id: id }));
  open().output(line({ event: "result", result: {
    status: "ERROR", conversation_id: id, error: "RESOURCE_EXHAUSTED: You exceeded your current quota.",
  } }));
  assert.equal(events().filter(event => event.data.kind === "provider-limit" && event.data.source === "protocol").length, 1);
});

test("a Claude transcript replay after Sprite worker death records only new messages and changed usage", t => {
  const { events, open } = recording(t, "claude");
  const row = (id: string, output: number) => line({
    type: "assistant", uuid: id, timestamp: "2026-01-01T00:00:00.000Z",
    message: { id, content: "Reply " + id, model: "fixture", usage: {
      input_tokens: 3, output_tokens: output, cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
    } },
  });
  const original = row("first", 4);
  open().post(original);
  const replay = original + row("first", 8) + row("second", 2);
  assert.equal(open().post(replay), Buffer.byteLength(replay));
  assert.equal(open().post(replay), Buffer.byteLength(replay));
  assert.deepEqual(events().filter(event => event.type === "message").map(event => event.data.id), ["first", "second"]);
  assert.deepEqual(events().filter(event => event.type === "usage").map(event => event.data.messageId), ["first", "first", "second"]);
  assert.equal(events().filter(event => event.data.kind === "hooks-ready").length, 1);
});
