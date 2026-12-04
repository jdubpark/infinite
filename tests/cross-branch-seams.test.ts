import test from "node:test";
import assert from "node:assert/strict";
import { chooseIntentChecker, startMode } from "../packages/host/src/evaluator-profiles.js";
import { familyOf } from "../packages/host/src/permission-families.js";
import { EVAL_PRIOR_MAX_MASS, posterior, type RoutingTarget } from "../packages/host/src/routing-posterior.js";
import type { EvalPriorInput } from "../packages/host/src/routing-types.js";
import { resolveLimitFallback, type TeamLineup, type TeamModelProfile } from "../packages/host/src/team-types.js";
import { limitFallbackEligibility } from "../packages/host/src/team-diagnostics.js";
import { TeamLauncher, type LauncherHost } from "../packages/host/src/team-launcher.js";
import { smallRun } from "./fixtures/team-prompt-run.js";
import { steeringInstructions, steeringTemplateVersion, teamPrompt } from "../packages/host/src/team-prompts.js";

const NOW = "2026-11-28T10:00:00.000Z";

test("a model token of auto never resolves a family, whatever namespace precedes it", () => {
  for (const model of ["auto", "openai/auto", "anthropic/auto", "antigravity/auto", "a/b/AUTO", "openai/auto@v1", "openai/auto:high", "openai/auto#high"]) {
    for (const provider of ["opencode", "antigravity", "claude", "codex", "grok"]) assert.equal(familyOf({ provider, model }), undefined, model);
  }
  assert.equal(familyOf({ provider: "opencode", model: "openai/gpt-6.2-astra" }), "gpt");
});

test("an antigravity profile takes the steering of the family its model names", () => {
  assert.equal(steeringTemplateVersion("antigravity", "claude-opus-5"), "claude52-v1");
  assert.equal(steeringTemplateVersion("antigravity", "gpt-6.2-astra"), "codex62-v1");
  for (const model of ["gemini-4-neon", "auto", undefined]) assert.equal(steeringTemplateVersion("antigravity", model), "gem4-v1");
  assert.match(steeringInstructions("antigravity", "claude-opus-5", "track4-product-ui"), /real browser.*screenshot/);
  assert.doesNotMatch(steeringInstructions("antigravity", "gemini-4-neon", "track4-product-ui"), /real browser/);
  for (const model of ["anthropic/claude-opus-5", "openai/gpt-6.2-astra", "unrecognized"]) {
    const prompt = teamPrompt(smallRun(), "project-manager", undefined, undefined, "antigravity", { id: "manager", label: "Manager", provider: "antigravity", model, effort: "high" });
    assert.match(prompt, /Antigravity print mode/);
    assert.doesNotMatch(prompt, /mcp__infinite_team__report|report tool of the infinite_team MCP server/);
  }
});

test("autonomous coordinator selection drops pooled coordinators that leave no independent evaluator", () => {
  const claude: TeamModelProfile = { id: "claude", label: "Claude", provider: "claude", model: "opus", effort: "high", tier: "strong" };
  const gemini: TeamModelProfile = { id: "gemini", label: "Gemini", provider: "antigravity", model: "gemini-4-neon", effort: "high", tier: "strong" };
  const gpt: TeamModelProfile = { id: "gpt", label: "GPT", provider: "codex", model: "gpt-6.2-astra", effort: "high", tier: "strong" };
  const manager = { ...gpt, limitFallback: gemini.id };
  const lineup: TeamLineup = {
    coordinator: claude, coordinators: [gemini, manager], integrator: claude, reviewer: manager, implementers: [manager], evaluators: [gemini],
  };
  const launcher = new TeamLauncher({ records: new Map() } as LauncherHost);
  const run = smallRun({ autonomy: startMode({ autonomy: "autonomous" }, lineup).mode, lineup });
  assert.equal(run.autonomy, "autonomous");
  const selected = launcher.memberProfile(run, "project-manager");
  assert.equal(selected?.id, manager.id);
  assert.deepEqual(chooseIntentChecker(lineup, selected, new Set()), { profile: gemini });
  const fallback = () => resolveLimitFallback(lineup, manager.id, new Set(["codex"]), limitFallbackEligibility(run, "project-manager"));
  assert.equal(fallback(), undefined);
  run.lineup = { ...lineup, coordinators: [gemini] };
  assert.equal(launcher.memberProfile(run, "project-manager")?.id, claude.id);
  run.autonomy = "supervised";
  assert.equal(launcher.memberProfile(run, "project-manager")?.id, gemini.id);
  assert.equal(fallback()?.id, gemini.id);
});

test("holdout priors never count as exact-cell evidence for a tracked target", () => {
  const target: RoutingTarget = { projectRef: "p", areaRef: "core", kind: "fix", featureMapRef: "fm", featureVersion: 1, point: "start" };
  const current = { epoch: 2, promptVersion: "live" };
  const prior: EvalPriorInput = { areaRef: "core", kind: "fix", profileEpoch: 2, promptVersion: "trial", trials: 30, resolved: 30, generatedAt: NOW };
  const priors = { expectedPromptVersion: "trial", rows: [prior] };
  const mass = (level: { posterior: { a: number; b: number } }) => level.posterior.a + level.posterior.b - 2;
  const untracked = posterior([], target, current, NOW, 1, undefined, priors).reward;
  assert.deepEqual([mass(untracked[1]!), mass(untracked[2]!) > 0], [0, true]);
  const tracked = posterior([], { ...target, track: "track4-product-ui" }, current, NOW, 1, undefined, priors).reward;
  assert.equal(mass(tracked[1]!), EVAL_PRIOR_MAX_MASS);
});
