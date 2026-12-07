import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHost } from "./helpers.js";
import { mixedLineup } from "./team-fixture.js";

const evaluator = { id: "codex-evaluator", label: "Evaluator", provider: "codex" as const, model: "gpt-6-astra", effort: "xhigh" as const, tier: "strong" as const };

test("/api/me carries the lineup's evaluator overlaps next to the lineup", { timeout: 30000 }, async () => {
  const external = mkdtempSync(join(tmpdir(), "infinite-evaluator-overlaps-"));
  const workspaceDir = join(external, "team-workspaces");
  mkdirSync(workspaceDir);
  const host = await startHost({ config: { teams: { workspaceDir, lineup: { ...mixedLineup, evaluators: [evaluator] } } } });
  try {
    for (const role of ["owner", "viewer"] as const) {
      const me = await host.fetchApi("/me", role);
      assert.equal(me.status, 200, JSON.stringify(me.body));
      assert.deepEqual(me.body.teams.evaluatorOverlaps, ["codex-evaluator"], role);
      assert.equal(me.body.teams.lineup.evaluators[0].id, "codex-evaluator");
    }
  } finally { await host.stop(); rmSync(external, { recursive: true, force: true }); }
});

test("/api/me omits evaluator overlaps without a lineup", { timeout: 30000 }, async () => {
  const external = mkdtempSync(join(tmpdir(), "infinite-evaluator-overlaps-"));
  const workspaceDir = join(external, "team-workspaces");
  mkdirSync(workspaceDir);
  const host = await startHost({ config: { teams: { workspaceDir } } });
  try {
    const me = await host.fetchApi("/me", "owner");
    assert.equal(me.status, 200, JSON.stringify(me.body));
    assert.equal(Object.hasOwn(me.body.teams, "evaluatorOverlaps"), false);
    assert.equal(Object.hasOwn(me.body.teams, "lineup"), false);
  } finally { await host.stop(); rmSync(external, { recursive: true, force: true }); }
});
