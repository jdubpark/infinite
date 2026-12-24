import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { HookPayloadError, startHookServer } from "../packages/host/src/hooks.js";
import { CodexReviewLink } from "../packages/host/src/sprites/codex-link.js";
import { codexViewerArgs } from "../packages/host/src/sprites/codex-profile.js";
import { openReviewThread } from "../packages/host/src/sprites/codex-thread.js";
import { SpritePty, type SpriteExit } from "../packages/host/src/sprites/member-pty.js";
import { teamReportEnvelopeSchema } from "../packages/host/src/team-types.js";
import { Journal } from "../packages/host/src/vault.js";
import { commit, git } from "./fixtures/sprite-collect.js";
import { hostEntryArgs, waitFor } from "./helpers.js";

const account = createHash("sha256").update(JSON.stringify(["user", null, "plus"])).digest("hex");

function app(t: TestContext, scenario: string) {
  const server = spawn(process.execPath, ["tests/fixtures/isolated-codex.mjs", scenario]);
  t.after(() => { server.kill(); });
  return server;
}

test("Codex refuses a paid or different account and requires positive isolated thread evidence", async t => {
  for (const scenario of ["api", "other", "fallback", "legacy", "memory"])
    await assert.rejects(openReviewThread(app(t, scenario), account), /could not be verified/, scenario);
});

test("Codex accepts one matching workspace routing notice after initialization and refuses other account events", async t => {
  const thread = await openReviewThread(app(t, "reviewer"), account);
  thread.close();
  for (const scenario of ["premature", "wrong-plan", "late-plan", "wrong-auth", "unknown", "request", "duplicate"])
    await assert.rejects(openReviewThread(app(t, scenario), account), /could not be verified/, scenario);
});

for (const scenario of ["reviewer", "intent-checker", "switched", "changed", "shell", "failed", "refused", "cancel",
  "limit", "no-diff", "partial-context", "partial-diff", "filtered", "paged", "split"]) {
  test("The Codex Sprite viewer and report channel handle " + scenario, { timeout: 30_000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), "review-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    git(dir, "init", "-q");
    writeFileSync(join(dir, "file"), "base");
    const base = commit(dir);
    const extra = scenario === "partial-diff" || scenario === "paged" ? "x".repeat(34_000) : "";
    const split = " ".repeat(32_758) + "gh" + "p_" + "x".repeat(36);
    writeFileSync(join(dir, "file"), scenario === "split" ? split : "committed change" + extra);
    const head = commit(dir);
    writeFileSync(join(dir, "file"), "uncommitted");
    const context = { objective: "assigned evidence" + (scenario === "partial-context" || scenario === "paged" ? "x".repeat(34_000) : "") };
    writeFileSync(join(dir, ".git/infinite-team-context.json"), JSON.stringify(context) + "\n");
    const pins = codexViewerArgs(base, head, context);
    writeFileSync(join(dir, "launch.json"), JSON.stringify({
      provider: "codex", argv: [process.execPath, ...hostEntryArgs("sprites/codex-viewer"), ...pins],
      cwd: dir, cols: 80, rows: 24, testOwnAccount: true, env: { HOME: dir },
    }), { mode: 0o600 });
    const service = spawn(process.execPath, [...hostEntryArgs("sprites/runner"), "serve", "--dir", dir]);
    t.after(() => { service.kill(); });
    const path = join(dir, "attach.sock");
    await waitFor(async () => existsSync(path), Boolean);
    const token = randomUUID(), team = { runId: randomUUID(), memberId: randomUUID(), revision: 1,
      role: scenario === "intent-checker" ? "intent-checker" : "reviewer" } as const;
    const journal = new Journal(join(dir, "events"), Buffer.alloc(32), randomUUID());
    const events: string[] = [];
    const hook = await startHookServer({ token, onError() {},
      onPayload(route, body) {
        if (scenario === "refused") throw new HookPayloadError(409);
        assert.equal(route, "team-report");
        const envelope = teamReportEnvelopeSchema.parse(body);
        assert.equal(envelope.runId, team.runId);
        assert.equal(envelope.memberId, team.memberId);
        assert.equal(envelope.revision, team.revision);
        assert.equal(envelope.report.kind, scenario === "intent-checker" ? "intent-check" : scenario === "split" ? "blocked" : "review");
        journal.append("team-report", envelope);
        events.push(route);
      },
    });
    t.after(() => hook.close());
    const hooks = { token, url: hook.url, teamRunId: team.runId, channelRun: () => undefined };
    const server = app(t, scenario), closed = once(server, "close");
    let threadId: string | undefined;
    const review = new CodexReviewLink(async signal => {
      const thread = await openReviewThread(server, account, signal);
      threadId = thread.id;
      return thread;
    }, team, pins, "Review the change.", {
      hooks, append(type, data) {
        if (type === "signal") assert.equal(data.kind, "provider-limit");
        if (type === "usage") {
          assert.equal(data.nativeId, threadId);
          assert.deepEqual(data.tokens, { input: 3, output: 2, reasoning: 1, cacheRead: 2, cacheWrite: 0 });
        }
        events.push(type);
        return journal.append(type, data);
      },
    });
    const pty = new SpritePty({ name: "test", dir, epoch: 1, apiUrl: "https://example.invalid", apiVersion: "2026-12-01", token: randomUUID() },
      { ...hooks, review }, { connected() {}, started() {}, checkpoint() {}, async flush() {}, link() {}, missing() {} },
      () => createConnection(path));
    t.after(() => pty.close());
    let visible = "";
    pty.onData(text => {
      visible += text;
      if (scenario === "cancel" && text.includes("Inspecting diff")) pty.kill("SIGTERM");
    });
    const done = new Promise<SpriteExit>(resolve => pty.onExit(resolve));
    const exit = await done;
    await closed;
    assert.doesNotMatch(visible, /assigned evidence|committed change/);
    if (["reviewer", "intent-checker", "paged", "split"].includes(scenario)) {
      assert.equal(exit.exitCode, 0);
      assert.deepEqual(events, ["lifecycle", "usage", "lifecycle", "team-report", "lifecycle"]);
    } else {
      assert.equal(exit.exitCode, 1);
      assert.equal(events.includes("team-report"), false);
      assert.ok(events.includes("lifecycle"));
      assert.equal(events.includes("signal"), scenario === "limit");
    }
  });
}
