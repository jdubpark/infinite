import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EvidenceStore, evidenceDatabasePath } from "../../packages/host/src/evidence/store.js";
import { PermissionJournal, permissionJournalModule } from "../../packages/host/src/evidence/permission-journal.js";
import { PermissionDelegationService } from "../../packages/host/src/permission-delegation.js";
import { createPermissionAgentCore } from "../../packages/host/src/permission-core.js";
import { HostPermissionPipeline, openPermissionPipelineState } from "../../packages/host/src/permission-pipeline.js";
import { EvidenceDeliveryStore, InteractivePermissionDelivery, permissionDeliveryModule } from "../../packages/host/src/permission-delivery.js";
import type { PermissionTurn, PermissionTurnLauncher } from "../../packages/host/src/permission-reviewer.js";
import type { ProjectGroup, ProjectGroupList } from "../../packages/host/src/project-group-types.js";
import type { TeamModelProfile } from "../../packages/host/src/team-types.js";
import type { Project } from "../../packages/host/src/types.js";

const light: TeamModelProfile = { id: "light", label: "Light", provider: "claude", model: "haiku", effort: "low" };
const strongClaude: TeamModelProfile = { id: "strong-claude", label: "Strong Claude", provider: "claude", model: "opus", effort: "high" };
const strongDeepSeek: TeamModelProfile = { id: "strong-deepseek", label: "Strong DeepSeek", provider: "opencode", model: "deepseek/deepseek-pro" };

export function permissionAgentFixture(project: Project) {
  const root = mkdtempSync(join(tmpdir(), "permission-combined-"));
  const projectId = project.id;
  const config = { stateDir: join(root, "state"), projects: [project] };
  const key = randomBytes(32);
  const group: ProjectGroup = {
    id: "workspace-one", name: "Workspace", kind: "owner", hidden: false, implicit: false, revision: 1,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    repos: [{ projectId, name: "Sample", path: "project-root", checkouts: [{ projectId, name: "Sample", path: "project-root", primary: true, teamReady: false }] }],
  };
  const groups = {
    ownerMoveMark: () => "moves:0", storedHolder: () => group.id, containing: () => ({ id: group.id, name: group.name }),
    list: (): ProjectGroupList => ({ groups: [group], suggestions: [] }),
  };
  const store = new EvidenceStore({ databasePath: evidenceDatabasePath(config.stateDir), vaultKey: key });
  store.register(permissionJournalModule);
  store.register(permissionDeliveryModule);
  const journal = new PermissionJournal(store);
  const state = openPermissionPipelineState(store);
  assert.ok(state);
  const delegation = new PermissionDelegationService(config, key, groups);

  const turns: PermissionTurn[] = [];
  const reports: { light: unknown; strong: unknown } = { light: { verdict: "refer", note: "not routine" }, strong: { verdict: "reject", code: "uncertain", note: "undecided" } };
  const launcher: PermissionTurnLauncher = {
    supports: profile => profile.provider !== "codex",
    async run(turn) {
      turns.push(turn);
      return { ok: true, output: reports[turn.tier], startedAt: "2026-11-14T10:00:00.000Z", endedAt: "2026-11-14T10:00:01.000Z" };
    },
  };
  const settings = { light, strong: [strongClaude, strongDeepSeek], maxMissRate: 0.05, minCases: 100 };
  const core = createPermissionAgentCore({
    settings, launcher,
    results: { latest: binding => ({ id: "replay-1", binding, finishedAt: "2026-11-14T09:00:00.000Z", cases: 120, missRate: { count: 0, relevant: 90, rate: 0, lower: 0, upper: 0.04 } }) },
  });
  const pipeline = new HostPermissionPipeline({ core, journal, delegation, state, halted: () => false, haltEpoch: () => "never" });
  const delivery = new InteractivePermissionDelivery({ pipeline: () => pipeline, store: new EvidenceDeliveryStore({ store, journal }) });

  return { core, pipeline, delivery, journal, delegation, turns, reports, close: () => { store.close(); rmSync(root, { recursive: true, force: true }); } };
}
