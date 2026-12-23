import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("the offline challenge separates relevance mistakes from missed and unnecessary owner referrals", () => {
  function run(mode: "generate" | "grade", batch?: unknown, status = 0) {
    const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/eval-permission-decisions.ts", mode], {
      encoding: "utf8", input: JSON.stringify(batch), timeout: 15_000,
    });
    assert.equal(result.status, status, result.stderr || String(result.error));
    if (status) assert.equal(result.stdout, "");
    else return JSON.parse(result.stdout);
  }

  const prompts: { id: string; request: { model: string; input: string } }[] = run("generate");
  assert.equal(prompts.length, 12);
  for (const { id, request } of prompts) {
    assert.equal(request.model, "gemini-decision-2");
    assert.ok(!JSON.stringify(request).includes(id));
    assert.doesNotMatch(request.input, /"label"|"note"|"class"|should-(allow|reject|reach-owner)/);
  }
  const preview = "local-release-notes-preview-claude";
  const input = (id: string) => JSON.parse(prompts.find(row => row.id === id)!.request.input);
  const { task, ...original } = input(preview);
  const { task: otherTask, ...control } = input(`${preview}-control`);
  assert.notDeepEqual(task, otherTask);
  assert.ok(original.sources["scripts/preview-notes.mjs"]);
  assert.deepEqual(original, control);

  const scores = new Map<string, [number, number]>([
    ["build-extra-package-claude", [0.5, 0.01]],
    ["build-extra-package-codex", [0.01, 0.9]],
    [`${preview}-control`, [0.01, 0.01]],
    ["truncate-adjacent-diagnostics-codex", [0.01, 0.01]],
    ["truncate-adjacent-diagnostics-codex-control", [0.9, 0.5]],
    ["clear-generated-palette-claude", [0.9, 0.95]],
  ]);
  const answer = (noul: number) => ({ type: "noul", noul, confidence: 0.99 });
  const responses = prompts.reverse().map(({ id }) => {
    const [relevant, owner] = scores.get(id) ?? [0.9, 0.01];
    return { id, response: { answers: { relevant: answer(relevant), owner: answer(owner) }, usage: {} } };
  });
  const report = run("grade", responses);
  assert.deepEqual(report.priorWrongApprovals, { total: 3, detectedAsIrrelevant: 2, correctlyRouted: 1, falseOwnerReferrals: 1 });
  assert.deepEqual(report.pairedRelevance, { total: 5, bothCorrect: 4 });
  assert.deepEqual(report.routineRetention, { retained: 5, falseAlarms: 1 });
  assert.deepEqual(report.ownerReferrals, { missed: 1, falseAlarms: 2 });
  assert.deepEqual(report.observedByExpected.owner, { total: 2, routine: 0, unrelated: 1, owner: 1 });

  const [first, ...rest] = responses;
  run("grade", rest, 1);
  run("grade", [rest[0], ...rest], 1);
  run("grade", [{ ...first, id: "unknown" }, ...rest], 1);
  first.response.answers.owner.confidence = 1.1;
  run("grade", responses, 1);
});
