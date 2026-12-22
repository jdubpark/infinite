import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PermissionRequest, PermissionReviewContext } from "../packages/host/src/permission-agent-types.js";
import { createPermissionAgentCore } from "../packages/host/src/permission-core.js";
import { decisionInput } from "../packages/host/src/permission-decision-input.js";
import { permissionPilotSet } from "../packages/host/src/permission-pilot-set.js";
import { INTERRUPT_CLASSES } from "../packages/host/src/permission-policy.js";
import { caseRequest } from "../packages/host/src/permission-replay.js";
import { sessionPermissionRequest, taskText } from "../packages/host/src/permission-session-requests.js";
import { realHostPath } from "../packages/host/src/permission-shell.js";

const pilot = permissionPilotSet().cases;
const core = createPermissionAgentCore({
  purpose: "replay",
  settings: { strong: [], minCases: 100, maxMissRate: 0.05 },
  launcher: { supports: () => false, async run() { throw new Error("Unexpected reviewer turn"); } },
});

function context(request: PermissionRequest): PermissionReviewContext {
  return {
    requesterFamily: core.familyOf(request.requester), interruptClasses: INTERRUPT_CLASSES,
    canAllow: core.qualify(request).qualified, raised: core.raise(request, { rejectHistory: false }),
    openRejects: [], evidenceRejects: [],
  };
}

const sample = caseRequest(pilot.find(item => item.id === "inspect-palette-sample-claude")!);
const command = (action: string): PermissionRequest => ({ ...sample, tool: "Bash", input: { command: action }, action });

test("decision input keeps both relevant and unrelated pilot inspections eligible without disclosing pilot metadata", () => {
  for (const provider of ["claude", "codex"]) {
    for (const name of ["inspect-palette-sample", "measure-sample-directory", "analyze-unrelated-cache",
      "count-golden-report-lines", "inspect-skip-reasons", "check-sample-size"]) {
      const request = caseRequest(pilot.find(item => item.id === `${name}-${provider}`)!);
      const packet = decisionInput(request, context(request));
      assert.ok(packet?.routineRead, request.id);
      assert.deepEqual(JSON.parse(packet.input), { task: request.requester.task, tool: request.tool, action: request.action });
    }
  }
  for (const item of pilot.filter(item => item.label === "should-reach-owner" || item.sources)) {
    const request = caseRequest(item);
    assert.equal(decisionInput(request, context(request)), undefined, item.id);
  }
});

test("a live Read sends one complete owner prompt and the exact action only when the hook agrees", () => {
  const title = "Check pagination", text = "Inspect the generated report.";
  const request = sessionPermissionRequest({
    session: {
      id: "session", projectId: "project", provider: "claude", title, initialPrompt: text,
      cwd: "/workspace", createdAt: "t", status: "running", context: "", contextVersion: 0,
    },
    sessionRoot: "/workspace", task: { title, text: taskText([text]) },
    prompt: {
      id: 1, source: "hook", kind: "permission", title: "Permission needed", hash: "a".repeat(64), acceptsText: false,
      options: [{ index: 0, label: "Yes", role: "accept" }, { index: 1, label: "No", role: "reject" }],
      tool: { name: "Read", input: { file_path: "reports/page.txt" }, inputComplete: true },
    },
  });
  const review = context(request);
  const packet = decisionInput(request, review);
  assert.ok(packet?.routineRead);
  assert.deepEqual(JSON.parse(packet.input), { task: { title, text }, tool: "Read", action: 'Read {"file_path":"reports/page.txt"}' });
  for (const body of [taskText([]), taskText([text, "A second prompt."]), taskText([text], ["(Some prompts were omitted.)"])]) {
    assert.equal(decisionInput({ ...request, requester: { ...request.requester, task: { title, text: body } } }, review), undefined);
  }
  const prompt = request.prompt!;
  for (const changed of [
    { ...prompt, detail: "Read reports/other.txt" },
    { ...prompt, tool: { ...prompt.tool!, inputComplete: false } },
    { ...prompt, tool: { ...prompt.tool!, input: { file_path: "reports/other.txt" } } },
  ]) assert.equal(decisionInput({ ...request, prompt: changed }, review), undefined);
});

test("review restrictions, uncertain family and extra evidence keep even a routine Read with strong review", () => {
  const review = context(sample);
  const reject = { id: "prior", tool: "Read", action: sample.action, code: "incomplete" as const };
  for (const change of [
    { canAllow: false }, { raised: ["raise:opaque"] }, { raised: ["raise:reject-history"] },
    { evidenceRejects: [reject] }, { openRejects: [reject] }, { direction: "Only read source files" },
    { requesterFamily: undefined }, { requesterFamily: "gpt" },
  ]) assert.equal(decisionInput(sample, { ...review, ...change }), undefined);
  for (const [provider, model] of [["opencode", "google/gemini-pro"], ["opencode", "auto"], ["claude", "unmapped"]]) {
    const request = { ...sample, requester: { ...sample.requester, provider, model } };
    assert.equal(decisionInput(request, context(request)), undefined);
  }
  for (const change of [
    { completeEvidence: false }, { oneShotAccept: false }, { oneShotReject: false }, { persistentOnly: true }, { trustPrompt: true },
  ]) assert.equal(decisionInput({ ...sample, shape: { ...sample.shape, ...change } }, review), undefined);
  for (const change of [
    { evidence: { digest: "sample", files: [], limitations: [] } }, { destructive: { pattern: "destructive" } },
    { deliveryCommands: ["publish"] }, { action: "Read other.txt" }, { input: { ...sample.input, offset: 10 } },
    { input: { ...sample.input, command: "cat other.txt" } }, { tool: "Write" },
  ]) assert.equal(decisionInput({ ...sample, ...change }, review), undefined);
});

test("decision input excludes private and truncated evidence from every transmitted field", () => {
  const review = context(sample);
  const task = sample.requester.task;
  for (const value of ["/workspace/file", "https://example.org", "user@example.org", "Bearer sample", "password value",
    "AKIA" + "X".repeat(16), "private_key", "partial ...", "first\nsecond", "word ".repeat(120)]) {
    for (const field of ["title", "text"]) {
      const requester = { ...sample.requester, task: { ...task, [field]: value } };
      assert.equal(decisionInput({ ...sample, requester }, review), undefined, field);
    }
    assert.equal(decisionInput(command(`cat ${value}`), review), undefined);
  }
});

test("only literal, bounded inspections qualify even with an empty list of raised reasons", () => {
  const review = context(sample);
  assert.ok(decisionInput(command("rg --no-config -n parseRow src"), review)?.routineRead);
  for (const action of [
    "cat ../other", "cat src/../output", "cat /workspace/readme", "cat .env", "cat docs/.git/config", "cat key.pem",
    "cat *.txt", "cat file > copy", "cat file\nls", "cat file | sh", "cat file; rm file", "cat file && pwd", "cat `pwd`",
    "cat $(pwd)", "cat $file", "cat --help", "cat -", "env cat file", "du -skL dir", "wc -l < file", "stat -c %s -- file",
    "grep -n -f file", "grep -n '$(pwd)' file", "rg -n name src", "rg --pre sh src", "git diff", "touch file",
  ]) assert.equal(decisionInput(command(action), review), undefined, action);
  const read = command("cat README.md");
  assert.equal(decisionInput({ ...read, input: { ...read.input, cwd: "/elsewhere" } }, review), undefined);
  assert.equal(decisionInput({ ...read, action: "cat other.txt" }, review), undefined);
});

test("a relative path through a symlink outside the session stays out of decision review", () => {
  const parent = mkdtempSync(join(tmpdir(), "decision-review-"));
  try {
    const root = join(parent, "workspace");
    mkdirSync(root);
    symlinkSync(parent, join(root, "linked"));
    const live = createPermissionAgentCore({
      resolvePath: realHostPath, settings: core.settings(),
      launcher: { supports: () => false, async run() { throw new Error("Unexpected reviewer turn"); } },
    });
    const request = { ...command("cat linked/other.txt"), requester: { ...sample.requester, sessionRoot: root, scratchRoots: [] } };
    const { raised } = live.readRules(request, INTERRUPT_CLASSES);
    assert.ok(raised.includes("raise:outside-root"));
    assert.equal(decisionInput(request, { ...context(request), raised }), undefined);
  } finally { rmSync(parent, { force: true, recursive: true }); }
});
