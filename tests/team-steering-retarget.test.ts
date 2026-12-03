import test from "node:test";
import assert from "node:assert/strict";
import { retargetForFallback } from "../packages/host/src/team-diagnostics.js";
import {
  appendBuiltPrompt,
  retargetBuiltPrompt,
  steeringInstructions,
  steeringTemplateVersion,
  teamPrompt,
  teamPromptSpec,
} from "../packages/host/src/team-prompts.js";
import { ENTRY_PROFILE, smallRun } from "./fixtures/team-prompt-run.js";

test("fallback switches family steering and preserves both the visual track and quoted guidance", () => {
  const claude = { ...ENTRY_PROFILE, model: "claude-sonnet-5.2" };
  const codex = { ...ENTRY_PROFILE, provider: "codex", model: "gpt-6.2-astra" } as const;
  const gemini = { id: "gemini", label: "Gemini", provider: "opencode", model: "antigravity/gemini-4-neon" } as const;
  const run = smallRun({
    brief: {
      title: "Visual QA",
      problem: "Check the changed flow.",
      evidence: [{ source: "brief", observation: "UI changed." }],
      dataShape: "One report.",
      acceptance: ["Record the visual result."],
      expectedOutcome: "Evidence for the review.",
      uiChanges: true,
      track: "track6b-visual-qa",
    },
  });
  const task = { id: "ui", title: "Update UI", instructions: "Exercise the changed flow.", paths: ["src/ui.ts"], dependsOn: [], revision: 1, status: "pending", track: "track4-product-ui" } as const;
  const work = { ...task, paths: [...task.paths], dependsOn: [...task.dependsOn] };
  const quoted = steeringInstructions("claude", claude.model, work.track);
  assert.match(quoted, /ownership of your assignment.*real browser.*screenshot/);
  const note = `Owner quoted:\n\n${quoted}`;
  const assignment = teamPromptSpec(run, "implementer", work, undefined, "claude", claude);
  const built = appendBuiltPrompt(assignment, note);
  for (const source of [codex, gemini]) {
    const prompt = teamPrompt(run, "implementer", work, undefined, source.provider, source);
    const restored = retargetForFallback(run, "implementer", { prompt }, source.id, claude, undefined, work.track);
    assert.equal(restored?.prompt, assignment.prompt);
    assert.deepEqual(restored?.promptSections?.find(section => section.kind === "steering"), { kind: "steering", track: work.track });
  }
  for (const initial of [built, { prompt: built.prompt }]) {
    let current = initial;
    for (const [provider, profile, version, guidance] of [
      ["codex", codex, "codex62-v1", /objective and pinned constraints.*verification gate/],
      ["opencode", gemini, "gem4-v1", /Halt and report missing data.*Prove relevant edge cases/],
      ["claude", claude, "claude52-v1", /Exercise the changed flow in a real browser/],
    ] as const) {
      const target = { provider, profile, role: "implementer" as const, entryTools: false };
      assert.equal(steeringTemplateVersion(provider, profile.model), version);
      const switched = retargetBuiltPrompt(current, target);
      assert.ok(switched?.promptSections);
      const expected = teamPrompt(run, "implementer", work, undefined, provider, profile);
      assert.match(expected, guidance);
      assert.equal(switched.prompt, `${expected}\n\n${note}`);
      current = switched;
    }
  }
  assert.match(teamPrompt(run, "reviewer", undefined, undefined, "claude", claude), /Reproduce the visual scenario in a real browser.*screenshot/);
  assert.doesNotMatch(teamPrompt(run, "permission-coordinator", undefined, undefined, "claude", claude), /ownership of your assignment|real browser.*screenshot/);
  assert.equal(steeringTemplateVersion("claude", "fable"), "claude52-v1");
  assert.equal(steeringTemplateVersion("codex"), "codex62-v1");
  assert.equal(steeringTemplateVersion("antigravity"), "gem4-v1");
  assert.equal(steeringTemplateVersion("opencode", "google/gemini-3-pro"), "gem4-v1");
  assert.equal(steeringTemplateVersion("opencode", "deepseek/deepseek-flash"), "default-v1");
});
