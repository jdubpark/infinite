import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectGroup, ProjectGroupList } from "../packages/host/src/project-group-types.js";
import { PermissionDelegationService } from "../packages/host/src/permission-delegation.js";
import { ProjectGroupService } from "../packages/host/src/project-groups.js";
import type { PermissionCoverageEntry } from "../packages/host/src/permission-delegation-types.js";
import { INTERRUPT_CLASSES, PERMISSION_POLICY_VERSION } from "../packages/host/src/permission-policy.js";
import type { Config, Project } from "../packages/host/src/types.js";
import { TeamError } from "../packages/host/src/team-workspace.js";
import { unseal, writeSealed } from "../packages/host/src/vault.js";

const actor = { deviceId: "owner-device" };
const request = () => ({ requestId: randomUUID() });

function makeGroup(id: string, name: string, ids: string[]): ProjectGroup {
  return {
    id,
    name,
    kind: "owner",
    hidden: false,
    repos: ids.map(projectId => ({
      projectId,
      name: projectId,
      path: "project-root",
      checkouts: [{ projectId, name: projectId, path: "project-root", primary: true, teamReady: false }],
    })),
    implicit: false,
    revision: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function makeImplicitGroup(id: string, name: string): ProjectGroup {
  return { ...makeGroup(id, name, [id]), kind: "implicit", implicit: true };
}

class FakeGroups {
  private readonly moves = new Map<string, number>();
  constructor(private groups: ProjectGroup[]) {}
  set(groups: ProjectGroup[]) { this.groups = groups; }
  ownerRegroup(groups: ProjectGroup[]) {
    const ids = new Set([...this.groups, ...groups].flatMap(group => group.repos.flatMap(repo => repo.checkouts.map(checkout => checkout.projectId))));
    const before = new Map([...ids].map(id => [id, this.containing(id)?.id]));
    this.groups = groups;
    for (const id of ids) if (before.get(id) !== this.containing(id)?.id) this.moves.set(id, (this.moves.get(id) ?? 0) + 1);
  }
  ownerMoveMark(projectId: string): string { return `fake-moves:${this.moves.get(projectId) ?? 0}`; }
  settledMembership(projectId: string) {
    const holder = this.containing(projectId);
    return holder && { moveMark: this.ownerMoveMark(projectId), holder };
  }
  storedHolder(projectId: string): string | undefined {
    return this.groups.find(value => !value.implicit && value.repos.some(repo => repo.checkouts.some(checkout => checkout.projectId === projectId)))?.id;
  }
  list(): ProjectGroupList { return { groups: this.groups, suggestions: [] }; }
  containing(projectId: string): { id: string; name: string } | undefined {
    const group = this.groups.find(value => value.repos.some(repo => repo.checkouts.some(checkout => checkout.projectId === projectId)));
    return group ? { id: group.id, name: group.name } : undefined;
  }
}

function fixture(ids = ["alpha", "beta"]) {
  const root = mkdtempSync(join(tmpdir(), "permission-delegation-"));
  const projects: Project[] = ids.map(id => ({ id, name: `${id} project`, path: join(root, "projects", id) }));
  const config = { stateDir: join(root, "state"), projects } as Config;
  const key = randomBytes(32);
  const groups = new FakeGroups([makeGroup("workspace-one", "Workspace One", ids)]);
  let now = Date.UTC(2026, 10, 14, 12);
  let writes = 0;
  const writeState = (file: string, stateKey: Buffer, scope: string, value: unknown) => {
    writes++;
    writeSealed(file, stateKey, scope, value);
  };
  const service = (options: { policyVersion?: number } = {}) =>
    new PermissionDelegationService(config, key, groups, { now: () => now, writeState, ...options });
  const file = join(config.stateDir, "permission-delegations", "state.sealed");
  const stored = (projectId: string, extra: Partial<PermissionCoverageEntry> = {}): PermissionCoverageEntry => ({
    projectId, act: "delegate", workspaceId: "workspace-one", by: "prior-owner",
    at: "2026-11-13T12:00:00.000Z", interruptClasses: [...INTERRUPT_CLASSES], policyVersion: 1,
    path: join(root, "projects", projectId), moveMark: groups.ownerMoveMark(projectId), ...extra,
  });
  return {
    root, config, key, groups, service, file, stored,
    get writes() { return writes; },
    get now() { return now; },
    set now(value: number) { now = value; },
    cleanup() { rmSync(root, { recursive: true, force: true }); },
  };
}

function failsWith(status: number, code: string) {
  return (error: unknown) => error instanceof TeamError && error.status === status && error.code === code;
}

test("a shared repository identity does not transfer one project's owner coverage to another", () => {
  const f = fixture();
  try {
    const sharedRepository = makeGroup("workspace-one", "Workspace One", ["alpha", "beta"]);
    sharedRepository.repos = [{
      ...sharedRepository.repos[0]!,
      key: "repository-key",
      checkouts: sharedRepository.repos.flatMap(repo => repo.checkouts),
    }];
    f.groups.set([sharedRepository]);
    const service = f.service();
    assert.deepEqual(service.coverage("alpha"), { covered: false, projectId: "alpha", reason: "not-covered" });
    assert.deepEqual(service.coverage("beta"), { covered: false, projectId: "beta", reason: "not-covered" });
    assert.deepEqual(service.coverage("missing"), { covered: false, projectId: "missing", reason: "unknown-project" });
    assert.equal(service.status()[0]!.state, "not-delegated");

    assert.equal(service.coverProject("alpha", request(), actor).covered, true);
    assert.deepEqual(service.coverage("beta"), { covered: false, projectId: "beta", reason: "not-covered" });
  } finally { f.cleanup(); }
});

test("a project joining a delegated workspace later remains uncovered and makes it partly delegated", () => {
  const f = fixture();
  try {
    f.groups.set([makeGroup("workspace-one", "Workspace One", ["alpha"]), makeGroup("workspace-two", "Workspace Two", ["beta"])]);
    const service = f.service();
    service.delegate("workspace-one", request(), actor);
    f.groups.set([makeGroup("workspace-one", "Workspace One", ["alpha", "beta"])]);

    assert.equal(service.coverage("beta").covered, false);
    assert.equal(service.status()[0]!.state, "partly-delegated");
    assert.deepEqual(service.status()[0]!.projects.map(project => [project.projectId, project.state]), [
      ["alpha", "covered"], ["beta", "not-covered"],
    ]);
  } finally { f.cleanup(); }
});

test("a host-made membership change preserves only the moved project's own coverage", () => {
  const f = fixture();
  try {
    f.groups.set([makeGroup("workspace-one", "Workspace One", ["alpha"]), makeGroup("workspace-two", "Workspace Two", ["beta"])]);
    const service = f.service();
    service.delegate("workspace-one", request(), actor);
    f.groups.set([makeGroup("workspace-two", "Workspace Two", ["alpha", "beta"])]);

    const moved = service.coverage("alpha");
    assert.equal(moved.covered, true);
    if (moved.covered) {
      assert.equal(moved.workspaceId, "workspace-two");
      assert.equal(moved.coverage.workspaceId, "workspace-one");
    }
    assert.deepEqual(service.coverage("beta"), { covered: false, projectId: "beta", reason: "not-covered" });
    assert.equal(service.status()[0]!.state, "partly-delegated");
  } finally { f.cleanup(); }
});

test("opt-out survives onboarding and is replaced only by an explicit delegate", () => {
  const f = fixture(["alpha"]);
  try {
    const service = f.service();
    const choice = service.optOut("alpha", request(), actor);
    assert.deepEqual(choice, { covered: false, projectId: "alpha", reason: "opt-out" });
    const onboarded = service.coverProject("alpha", request(), actor);
    assert.deepEqual(onboarded, { covered: false, projectId: "alpha", reason: "opt-out" });
    assert.equal(service.status()[0]!.projects[0]!.state, "opt-out");

    const delegated = service.delegate("workspace-one", request(), actor);
    assert.deepEqual(delegated.replacedOptOuts, ["alpha"]);
    assert.equal(service.coverage("alpha").covered, true);
    assert.equal(service.status()[0]!.projects[0]!.state, "covered");
  } finally { f.cleanup(); }
});

test("repeat onboarding preserves a delegated entry and its direction", () => {
  const f = fixture(["alpha"]);
  try {
    const service = f.service();
    service.delegate("workspace-one", { ...request(), direction: "Keep this narrow." }, actor);
    const original = service.coverage("alpha");
    f.now += 1000;

    const repeated = service.coverProject("alpha", request(), actor);
    assert.deepEqual(repeated, original);
    const delegatedAgain = service.delegate("workspace-one", request(), actor);
    assert.equal(delegatedAgain.view.projects[0]!.state, "covered");
    const current = service.coverage("alpha");
    assert.equal(current.covered, true);
    if (current.covered) assert.equal(current.coverage.direction, "Keep this narrow.");
  } finally { f.cleanup(); }
});

test("revoke removes current workspace coverage without creating an opt-out", () => {
  const f = fixture();
  try {
    const service = f.service();
    service.delegate("workspace-one", request(), actor);
    const view = service.revoke("workspace-one", request(), actor);
    assert.equal(view.state, "not-delegated");
    assert.deepEqual(view.projects.map(project => project.state), ["not-covered", "not-covered"]);
    assert.deepEqual(service.coverage("alpha"), { covered: false, projectId: "alpha", reason: "not-covered" });
    const state = unseal<{ optOuts: Record<string, unknown> }>(
      f.key, "permission-delegations", readFileSync(join(f.config.stateDir, "permission-delegations", "state.sealed"), "utf8"),
    );
    assert.deepEqual(state.optOuts, {});
  } finally { f.cleanup(); }
});

test("onboarding does not restore coverage removed by owner regrouping, but delegate can", () => {
  const f = fixture(["alpha"]);
  try {
    const service = f.service();
    service.delegate("workspace-one", request(), actor);
    f.groups.ownerRegroup([makeGroup("workspace-two", "Workspace Two", ["alpha"])]);
    assert.deepEqual(service.coverage("alpha"), { covered: false, projectId: "alpha", reason: "not-covered" });

    assert.deepEqual(service.coverProject("alpha", request(), actor), { covered: false, projectId: "alpha", reason: "not-covered" });
    assert.equal(service.delegate("workspace-two", request(), actor).view.state, "delegated");
    assert.equal(service.coverage("alpha").covered, true);
  } finally { f.cleanup(); }
});

test("onboarding does not restore revoked coverage, but delegate can", () => {
  const f = fixture(["alpha"]);
  try {
    const service = f.service();
    service.delegate("workspace-one", request(), actor);
    service.revoke("workspace-one", request(), actor);

    assert.deepEqual(service.coverProject("alpha", request(), actor), { covered: false, projectId: "alpha", reason: "not-covered" });
    assert.equal(service.delegate("workspace-one", request(), actor).view.state, "delegated");
    assert.equal(service.coverage("alpha").covered, true);
  } finally { f.cleanup(); }
});

test("delegate applies explicit direction text to every covered entry", () => {
  const f = fixture();
  try {
    const result = f.service().delegate("workspace-one", { ...request(), direction: "Only allow routine project work." }, actor);
    assert.equal(result.view.direction, "Only allow routine project work.");
    assert.deepEqual(result.view.projects.map(project => project.state), ["covered", "covered"]);
    for (const id of ["alpha", "beta"]) {
      const coverage = f.service().coverage(id);
      assert.equal(coverage.covered, true);
      if (coverage.covered) {
        assert.deepEqual(coverage.coverage, {
          projectId: id,
          act: "delegate",
          workspaceId: "workspace-one",
          by: actor.deviceId,
          at: "2026-11-14T12:00:00.000Z",
          interruptClasses: [...INTERRUPT_CLASSES],
          policyVersion: PERMISSION_POLICY_VERSION,
          path: join(f.root, "projects", id),
          moveMark: f.groups.ownerMoveMark(id),
          direction: "Only allow routine project work.",
        });
      }
    }
  } finally { f.cleanup(); }
});

test("direction text accepts 4,000 characters and rejects longer text without writing", () => {
  const f = fixture(["alpha"]);
  try {
    const service = f.service();
    const maximum = "n".repeat(4000);
    const result = service.delegate("workspace-one", { ...request(), direction: `  ${maximum}  ` }, actor);
    assert.equal(result.view.direction, maximum);
    const writesBeforeInvalid = f.writes;

    assert.throws(() => service.delegate("workspace-one", { ...request(), direction: `${maximum}n` }, actor));
    assert.throws(() => service.delegate("workspace-one", { ...request(), direction: " \t  " }, actor));
    assert.equal(f.writes, writesBeforeInvalid);
  } finally { f.cleanup(); }
});

test("null direction clears text from every covered entry", () => {
  const f = fixture();
  try {
    const service = f.service();
    service.delegate("workspace-one", { ...request(), direction: "Narrow direction." }, actor);
    const cleared = service.delegate("workspace-one", { ...request(), direction: null }, actor);
    assert.equal(cleared.view.direction, undefined);
    for (const id of ["alpha", "beta"]) {
      const coverage = service.coverage(id);
      assert.equal(coverage.covered, true);
      if (coverage.covered) assert.equal(coverage.coverage.direction, undefined);
    }
  } finally { f.cleanup(); }
});

test("omitted direction preserves a shared text and applies it to newly covered members", () => {
  const f = fixture();
  try {
    f.groups.set([makeGroup("workspace-one", "Workspace One", ["alpha"]), makeGroup("workspace-two", "Workspace Two", ["beta"])]);
    const service = f.service();
    service.delegate("workspace-one", { ...request(), direction: "Keep this boundary." }, actor);
    f.groups.set([makeGroup("workspace-one", "Workspace One", ["alpha", "beta"])]);
    const result = service.delegate("workspace-one", request(), actor);

    assert.equal(result.view.direction, "Keep this boundary.");
    for (const id of ["alpha", "beta"]) {
      const coverage = service.coverage(id);
      assert.equal(coverage.covered, true);
      if (coverage.covered) assert.equal(coverage.coverage.direction, "Keep this boundary.");
    }
  } finally { f.cleanup(); }
});

test("omitted direction refuses mixed existing text and asks for an explicit direction", () => {
  const f = fixture();
  try {
    f.groups.set([makeGroup("workspace-one", "Workspace One", ["alpha"]), makeGroup("workspace-two", "Workspace Two", ["beta"])]);
    const service = f.service();
    service.delegate("workspace-one", { ...request(), direction: "Alpha boundary." }, actor);
    service.coverProject("beta", request(), actor);
    f.groups.set([makeGroup("workspace-one", "Workspace One", ["alpha", "beta"])]);
    const writesBeforeConflict = f.writes;

    assert.throws(() => service.delegate("workspace-one", request(), actor), failsWith(409, "permission-delegation-direction-conflict"));
    assert.equal(f.writes, writesBeforeConflict);
    const resolved = service.delegate("workspace-one", { ...request(), direction: null }, actor);
    assert.equal(resolved.view.state, "delegated");
    assert.equal(resolved.view.direction, undefined);
  } finally { f.cleanup(); }
});

test("authorityHash changes when policy version, classes, direction, or time changes", () => {
  const f = fixture(["alpha"]);
  try {
    const service = f.service();
    service.coverProject("alpha", request(), actor);
    const file = join(f.config.stateDir, "permission-delegations", "state.sealed");
    const state = unseal<{ entries: Record<string, PermissionCoverageEntry>; optOuts: Record<string, unknown>; receipts: Record<string, unknown> }>(
      f.key, "permission-delegations", readFileSync(file, "utf8"),
    );
    const base = state.entries.alpha!;
    const original = service.coverage("alpha");
    assert.equal(original.covered, true);
    if (!original.covered) return;

    const changes: Array<Partial<PermissionCoverageEntry>> = [
      { policyVersion: base.policyVersion + 1 },
      { interruptClasses: [...base.interruptClasses, "additional-pinned-class"] },
      { direction: "A new boundary." },
      { at: "2026-11-14T12:00:01.000Z" },
    ];
    for (const change of changes) {
      writeSealed(file, f.key, "permission-delegations", {
        ...state,
        entries: { ...state.entries, alpha: { ...base, ...change } },
      });
      const changed = f.service().coverage("alpha");
      assert.equal(changed.covered, true);
      if (changed.covered) assert.notEqual(changed.authorityHash, original.authorityHash);
    }
  } finally { f.cleanup(); }
});

test("authorityHash includes the host policy version in force", () => {
  const f = fixture(["alpha"]);
  try {
    const recorded = f.service({ policyVersion: 7 }).coverProject("alpha", request(), actor);
    const laterRelease = f.service({ policyVersion: 8 }).coverage("alpha");

    assert.equal(recorded.covered, true);
    assert.equal(laterRelease.covered, true);
    if (recorded.covered && laterRelease.covered) {
      assert.equal(recorded.coverage.policyVersion, 7);
      assert.equal(laterRelease.coverage.policyVersion, 7, "the stored entry remains pinned to its original policy");
      assert.notEqual(laterRelease.authorityHash, recorded.authorityHash);
    }
  } finally { f.cleanup(); }
});

test("classes in force retain a pinned class absent from this release", () => {
  const f = fixture(["alpha"]);
  try {
    writeSealed(f.file, f.key, "permission-delegations", {
      entries: { alpha: f.stored("alpha", { interruptClasses: ["retired-interrupt-class"] }) },
      optOuts: {}, knownProjectIds: ["alpha"], receipts: {},
    });
    const coverage = f.service().coverage("alpha");

    assert.equal(coverage.covered, true);
    if (coverage.covered) {
      assert.ok(coverage.interruptClasses.includes("retired-interrupt-class"));
      assert.deepEqual(coverage.interruptClasses, [...INTERRUPT_CLASSES, "retired-interrupt-class"]);
    }
  } finally { f.cleanup(); }
});

test("request replay returns the saved result without a second write and conflicting reuse is rejected", () => {
  const f = fixture(["alpha"]);
  try {
    const service = f.service();
    const input = { ...request(), direction: "Stable replay." };
    const first = service.delegate("workspace-one", input, actor);
    const afterFirst = f.writes;
    const replayed = service.delegate("workspace-one", input, actor);

    assert.deepEqual(replayed, first);
    assert.equal(f.writes, afterFirst);
    assert.throws(() => service.delegate("workspace-one", { ...input, direction: "Different request." }, actor), failsWith(409, "request-conflict"));
    assert.equal(f.writes, afterFirst);
  } finally { f.cleanup(); }
});

test("coverage and request receipts survive a restart", () => {
  const f = fixture(["alpha"]);
  try {
    const input = request();
    const first = f.service();
    const result = first.coverProject("alpha", input, actor);
    const restarted = f.service();

    assert.deepEqual(restarted.coverProject("alpha", input, actor), result);
    assert.deepEqual(restarted.coverage("alpha"), result);
  } finally { f.cleanup(); }
});

test("invalid sealed state fails with the fixed error before loading any entries", () => {
  const f = fixture();
  try {
    writeSealed(f.file, f.key, "permission-delegations", {
      entries: { alpha: f.stored("alpha"), beta: { ...f.stored("beta"), act: "invalid-act" } },
      optOuts: {},
      knownProjectIds: ["alpha", "beta"],
      receipts: {},
    });

    assert.throws(() => f.service(), error => error instanceof Error && error.message === "Invalid permission-delegation state");
  } finally { f.cleanup(); }
});

test("sealed state does not expose direction text in plaintext", () => {
  const f = fixture(["alpha"]);
  try {
    const direction = "private-direction-text-for-sealing-check";
    f.service().delegate("workspace-one", { ...request(), direction }, actor);
    const raw = readFileSync(join(f.config.stateDir, "permission-delegations", "state.sealed"), "utf8");

    assert.equal(raw.includes(direction), false);
  } finally { f.cleanup(); }
});

test("delegateAll covers each listed workspace and reports replaced opt-outs", () => {
  const f = fixture();
  try {
    f.groups.set([makeGroup("workspace-one", "Workspace One", ["alpha"]), makeGroup("workspace-two", "Workspace Two", ["beta"])]);
    const service = f.service();
    service.optOut("beta", request(), actor);
    const result = service.delegateAll(request(), actor);

    assert.deepEqual(result.views.map(view => view.workspaceId), ["workspace-one", "workspace-two"]);
    assert.deepEqual(result.views.map(view => view.state), ["delegated", "delegated"]);
    assert.deepEqual(result.replacedOptOuts, ["beta"]);
  } finally { f.cleanup(); }
});

test("an owner regrouping ends the moved project's coverage with no write to this service, and moving it back restores nothing", () => {
  const f = fixture();
  try {
    const service = f.service();
    service.delegate("workspace-one", request(), actor);
    const writesBefore = f.writes;

    f.groups.ownerRegroup([makeGroup("workspace-one", "Workspace One", ["beta"]), makeGroup("workspace-two", "Workspace Two", ["alpha"])]);
    assert.deepEqual(service.coverage("alpha"), { covered: false, projectId: "alpha", reason: "not-covered" });
    assert.equal(service.coverage("beta").covered, true);
    assert.deepEqual(service.status().map(view => [view.workspaceId, view.state]), [
      ["workspace-one", "delegated"], ["workspace-two", "not-delegated"],
    ]);
    assert.equal(f.writes, writesBefore);

    f.groups.ownerRegroup([makeGroup("workspace-one", "Workspace One", ["alpha", "beta"])]);
    assert.deepEqual(service.coverage("alpha"), { covered: false, projectId: "alpha", reason: "not-covered" });
    assert.equal(service.status()[0]!.state, "partly-delegated");
    assert.deepEqual(service.coverProject("alpha", request(), actor), { covered: false, projectId: "alpha", reason: "not-covered" });
    assert.equal(service.delegate("workspace-one", request(), actor).view.state, "delegated");
    assert.equal(service.coverage("alpha").covered, true);
  } finally { f.cleanup(); }
});

test("a regrouping made while this service could not write or was not running still ends coverage after recovery", () => {
  const f = fixture();
  try {
    let failing = false;
    const writeState = (file: string, stateKey: Buffer, scope: string, value: unknown) => {
      if (failing) throw new Error("write failed");
      writeSealed(file, stateKey, scope, value);
    };
    const service = new PermissionDelegationService(f.config, f.key, f.groups, { writeState });
    service.delegate("workspace-one", request(), actor);

    failing = true;
    f.groups.ownerRegroup([makeGroup("workspace-one", "Workspace One", ["beta"]), makeGroup("workspace-two", "Workspace Two", ["alpha"])]);
    assert.deepEqual(service.coverage("alpha"), { covered: false, projectId: "alpha", reason: "not-covered" });
    assert.throws(() => service.revoke("workspace-one", request(), actor), /write failed/);
    failing = false;

    const restarted = f.service();
    assert.deepEqual(restarted.coverage("alpha"), { covered: false, projectId: "alpha", reason: "not-covered" });
    assert.equal(restarted.coverage("beta").covered, true);
  } finally { f.cleanup(); }
});

test("the owner's preflight counts saved grants even when the covered project has left the host", () => {
  const f = fixture(["alpha", "beta"]);
  try {
    const service = f.service();
    service.coverProject("alpha", request(), actor);
    service.optOut("beta", request(), actor);
    f.config.projects = f.config.projects.filter(project => project.id === "beta");
    f.groups.set([makeGroup("workspace-one", "Workspace One", ["beta"])]);
    const restarted = f.service();
    assert.equal(restarted.status()[0].state, "not-delegated");
    assert.equal(restarted.statusFor("owner").savedProjectGrants, 1);
    restarted.revoke("alpha", request(), actor);
    assert.equal(restarted.statusFor("owner").savedProjectGrants, 0);
  } finally { f.cleanup(); }
});

test("an opt-out, a revocation and the onboarding history survive a project that leaves the host and returns", () => {
  const f = fixture(["alpha", "beta", "gamma"]);
  try {
    const service = f.service();
    service.optOut("alpha", request(), actor);
    service.coverProject("beta", request(), actor);
    service.revoke("workspace-one", request(), actor);
    const enrolled = [...f.config.projects];

    f.config.projects = enrolled.filter(project => project.id === "gamma");
    f.groups.set([makeGroup("workspace-one", "Workspace One", ["gamma"])]);
    assert.deepEqual(service.coverage("alpha"), { covered: false, projectId: "alpha", reason: "unknown-project" });
    assert.deepEqual(service.status()[0]!.projects.map(project => project.projectId), ["gamma"]);
    service.coverProject("gamma", request(), actor);
    service.optOut("gamma", request(), actor);

    f.config.projects = enrolled;
    f.groups.set([makeGroup("workspace-one", "Workspace One", ["alpha", "beta", "gamma"])]);
    const restarted = f.service();
    assert.deepEqual(restarted.coverProject("alpha", request(), actor), { covered: false, projectId: "alpha", reason: "opt-out" });
    assert.deepEqual(restarted.coverProject("beta", request(), actor), { covered: false, projectId: "beta", reason: "not-covered" });
    assert.deepEqual(restarted.status()[0]!.projects.map(project => project.state), ["opt-out", "not-covered", "opt-out"]);
  } finally { f.cleanup(); }
});

test("another checkout enrolled under a covered project's id is not covered until the owner delegates it", () => {
  const f = fixture(["alpha"]);
  try {
    const service = f.service();
    service.delegate("workspace-one", request(), actor);
    f.config.projects = [{ id: "alpha", name: "alpha project", path: join(f.root, "projects", "another-checkout") }];

    assert.deepEqual(service.coverage("alpha"), { covered: false, projectId: "alpha", reason: "not-covered" });
    assert.equal(service.status()[0]!.state, "not-delegated");
    assert.deepEqual(service.coverProject("alpha", request(), actor), { covered: false, projectId: "alpha", reason: "not-covered" });
    assert.equal(service.delegate("workspace-one", request(), actor).view.state, "delegated");
    assert.equal(service.coverage("alpha").covered, true);
  } finally { f.cleanup(); }
});

test("a replayed request id returns its recorded result and restores no coverage", () => {
  const f = fixture();
  try {
    f.groups.set([makeGroup("workspace-one", "Workspace One", ["alpha"]), makeGroup("workspace-two", "Workspace Two", ["beta"])]);
    const service = f.service();
    const delegated = request(), onboarded = request(), all = request();
    const first = service.delegate("workspace-one", delegated, actor);
    service.revoke("workspace-one", request(), actor);
    const covered = service.coverProject("beta", onboarded, actor);
    const everything = service.delegateAll(all, actor);
    service.revoke("workspace-one", request(), actor);
    service.revoke("workspace-two", request(), actor);
    f.groups.ownerRegroup([makeGroup("workspace-one", "Workspace One", ["alpha", "beta"])]);
    const writesBefore = f.writes;

    assert.deepEqual(service.delegate("workspace-one", delegated, actor), first);
    assert.deepEqual(service.coverProject("beta", onboarded, actor), covered);
    assert.deepEqual(service.delegateAll(all, actor), everything);
    assert.equal(f.writes, writesBefore);
    for (const id of ["alpha", "beta"])
      assert.deepEqual(service.coverage(id), { covered: false, projectId: id, reason: "not-covered" });
    assert.equal(f.service().status()[0]!.state, "not-delegated");
  } finally { f.cleanup(); }
});

function realGroups(f: ReturnType<typeof fixture>) {
  const config = { ...f.config, sync: { homeDir: join(f.root, "home") }, teams: { workspaceDir: join(f.root, "workspace") } } as Config;
  const groups = new ProjectGroupService(config, f.key, undefined, { git: () => undefined });
  return { config, groups, service: new PermissionDelegationService(config, f.key, groups) };
}

test("with the real group service, coverage ends when the owner removes a project from the workspace that carries its id", () => {
  const f = fixture();
  try {
    const { config, groups, service } = realGroups(f);
    assert.equal(service.delegate("alpha", request(), actor).view.state, "delegated");

    const stored = groups.update("alpha", { requestId: randomUUID(), revision: 1, name: "Alpha Space" });
    assert.equal(service.coverage("alpha").covered, true, "storing the implicit workspace moves nothing");
    const joined = groups.update("alpha", { requestId: randomUUID(), revision: stored.revision, repos: ["alpha", "beta"] });
    assert.equal(service.coverage("alpha").covered, true);
    assert.deepEqual(service.coverage("beta"), { covered: false, projectId: "beta", reason: "not-covered" });

    groups.update("alpha", { requestId: randomUUID(), revision: joined.revision, repos: ["beta"] });
    assert.deepEqual(service.coverage("alpha"), { covered: false, projectId: "alpha", reason: "not-covered" });
    assert.deepEqual(new PermissionDelegationService(config, f.key, new ProjectGroupService(config, f.key, undefined, { git: () => undefined })).coverage("alpha"),
      { covered: false, projectId: "alpha", reason: "not-covered" });
  } finally { f.cleanup(); }
});

test("an id shared by a stored and an implicit workspace is revoked whole and refused for one delegation", () => {
  const f = fixture();
  try {
    f.groups.set([makeGroup("alpha", "Alpha", ["beta"]), makeImplicitGroup("alpha", "alpha project")]);
    const service = f.service();
    assert.deepEqual(service.status().map(view => view.workspaceId), ["alpha", "alpha"], "the stored project that holds beta and the implicit project of alpha");

    assert.throws(() => service.delegate("alpha", request(), actor), failsWith(409, "permission-workspace-ambiguous"));
    for (const id of ["alpha", "beta"]) assert.equal(service.coverage(id).covered, false, id);
    service.delegateAll(request(), actor);
    for (const id of ["alpha", "beta"]) assert.equal(service.coverage(id).covered, true, id);

    const view = service.revoke("alpha", request(), actor);
    assert.equal(view.state, "not-delegated");
    assert.deepEqual(view.projects.map(project => [project.projectId, project.state]).sort(), [["alpha", "not-covered"], ["beta", "not-covered"]]);
    for (const id of ["alpha", "beta"]) assert.deepEqual(service.coverage(id), { covered: false, projectId: id, reason: "not-covered" });
    assert.deepEqual(service.status().map(status => status.state), ["not-delegated", "not-delegated"]);
  } finally { f.cleanup(); }
});

test("with the real group service, a project id names the workspace that holds it and an unknown id is refused", () => {
  const f = fixture();
  try {
    const { groups, service } = realGroups(f);
    const client = groups.create({ requestId: randomUUID(), name: "Client", repos: ["alpha", "beta"] });
    assert.notEqual(client.id, "alpha");

    const delegated = service.delegate("alpha", request(), actor);
    assert.deepEqual([delegated.view.workspaceId, delegated.view.state], [client.id, "delegated"]);
    assert.equal(service.revoke("beta", request(), actor).workspaceId, client.id);
    for (const id of ["alpha", "beta"]) assert.equal(service.coverage(id).covered, false, id);
    assert.throws(() => service.delegate("missing", request(), actor), failsWith(404, "project-group-not-found"));
    assert.throws(() => service.revoke("missing", request(), actor), failsWith(404, "project-group-not-found"));
  } finally { f.cleanup(); }
});

test("with the real group service, an owner act on a workspace ends the entry of a member that is off the host at that time", () => {
  const f = fixture(["alpha", "beta", "gamma"]);
  try {
    const { config, groups, service } = realGroups(f);
    const workspace = groups.create({ requestId: randomUUID(), name: "Client", repos: ["alpha", "beta"] }).id;
    const leave = (id: string) => config.projects.splice(config.projects.findIndex(project => project.id === id), 1)[0]!;
    const notCovered = (id: string) => ({ covered: false, projectId: id, reason: "not-covered" });

    let away = leave("beta");
    service.delegate(workspace, request(), actor);
    service.revoke(workspace, request(), actor);
    config.projects.push(away);
    assert.equal(service.coverProject("beta", request(), actor).covered, true);

    service.delegate(workspace, { ...request(), direction: "Wide." }, actor);
    away = leave("alpha");
    const revoked = service.revoke("alpha", request(), actor);
    assert.deepEqual([revoked.workspaceId, revoked.state], [workspace, "not-delegated"]);
    config.projects.push(away);
    assert.deepEqual(service.coverage("alpha"), notCovered("alpha"));
    assert.equal(service.status().find(view => view.workspaceId === workspace)?.state, "not-delegated");

    service.delegate(workspace, { ...request(), direction: "Wide." }, actor);
    away = leave("alpha");
    service.delegate(workspace, { ...request(), direction: "Narrow." }, actor);
    config.projects.push(away);
    assert.deepEqual(service.coverage("alpha"), notCovered("alpha"));
    assert.equal(service.status().find(view => view.workspaceId === workspace)?.state, "partly-delegated");

    service.delegateAll(request(), actor);
    away = leave("gamma");
    service.delegateAll(request(), actor);
    config.projects.push(away);
    assert.deepEqual(service.coverage("gamma"), notCovered("gamma"));
    assert.equal(service.coverage("alpha").covered, true);

    away = leave("beta");
    assert.deepEqual(service.coverage("beta"), { covered: false, projectId: "beta", reason: "unknown-project" });
    config.projects.push(away);
    assert.equal(service.coverage("beta").covered, true);
  } finally { f.cleanup(); }
});

test("with the real group service, the id of a project that left the host still ends its entry", () => {
  const f = fixture();
  try {
    const { config, service } = realGroups(f);
    service.delegate("alpha", request(), actor);
    const away = config.projects.splice(config.projects.findIndex(project => project.id === "alpha"), 1)[0]!;

    assert.deepEqual(service.revoke("alpha", request(), actor), { workspaceId: "alpha", name: "alpha", state: "not-delegated", projects: [] });
    assert.throws(() => service.revoke("alpha", request(), actor), failsWith(404, "project-group-not-found"));
    config.projects.push(away);
    assert.deepEqual(service.coverage("alpha"), { covered: false, projectId: "alpha", reason: "not-covered" });
    assert.deepEqual(service.coverProject("alpha", request(), actor), { covered: false, projectId: "alpha", reason: "not-covered" });
  } finally { f.cleanup(); }
});

test("an owner act by an id also ends the entry of the absent project that carries that id", () => {
  const f = fixture();
  try {
    const storedAlpha = makeGroup("alpha", "Alpha", ["beta"]);
    const implicitAlpha = makeImplicitGroup("alpha", "alpha project");
    f.groups.set([storedAlpha, implicitAlpha]);
    const service = f.service();
    const leave = () => {
      const removed = f.config.projects.splice(f.config.projects.findIndex(project => project.id === "alpha"), 1)[0]!;
      f.groups.set([storedAlpha]);
      return removed;
    };
    const notCovered = { covered: false, projectId: "alpha", reason: "not-covered" };

    service.delegateAll({ ...request(), direction: "Wide." }, actor);
    let away = leave();
    assert.equal(service.revoke("alpha", request(), actor).state, "not-delegated");
    f.config.projects.push(away);
    f.groups.set([storedAlpha, implicitAlpha]);
    const restarted = f.service();
    assert.deepEqual(restarted.coverage("alpha"), notCovered);
    assert.equal(restarted.coverage("beta").covered, false);

    service.delegateAll({ ...request(), direction: "Wide." }, actor);
    away = leave();
    assert.equal(service.delegate("alpha", { ...request(), direction: "Narrow." }, actor).view.direction, "Narrow.");
    f.config.projects.push(away);
    f.groups.set([storedAlpha, implicitAlpha]);
    assert.deepEqual(service.coverage("alpha"), notCovered);
    const beta = service.coverage("beta");
    assert.equal(beta.covered && beta.coverage.direction, "Narrow.");
  } finally { f.cleanup(); }
});

test("after a failed write the stored state is read again, so a published change holds and an unpublished one does not", () => {
  const f = fixture();
  try {
    let fail: "never" | "before" | "after" = "never";
    const writeState = (file: string, stateKey: Buffer, scope: string, value: unknown) => {
      if (fail === "before") throw new Error("write failed");
      writeSealed(file, stateKey, scope, value);
      if (fail === "after") throw new Error("sync failed");
    };
    const service = new PermissionDelegationService(f.config, f.key, f.groups, { writeState });
    const notCovered = (id: string) => ({ covered: false, projectId: id, reason: "not-covered" });
    service.delegate("workspace-one", request(), actor);

    const revocation = request();
    fail = "after";
    assert.throws(() => service.revoke("workspace-one", revocation, actor), /sync failed/);
    fail = "never";
    assert.deepEqual(service.coverage("alpha"), notCovered("alpha"));
    service.optOut("beta", request(), actor);
    assert.deepEqual(f.service().coverage("alpha"), notCovered("alpha"));
    assert.equal(service.revoke("workspace-one", revocation, actor).state, "not-delegated", "the retried request finds its receipt");

    service.delegate("workspace-one", request(), actor);
    fail = "before";
    assert.throws(() => service.revoke("workspace-one", request(), actor), /write failed/);
    fail = "never";
    assert.equal(service.coverage("alpha").covered, true);
    assert.equal(f.service().coverage("alpha").covered, true);

    fail = "before";
    assert.throws(() => service.revoke("workspace-one", request(), actor), /write failed/);
    fail = "never";
    const stored = readFileSync(f.file);
    writeFileSync(f.file, "not a sealed state\n");
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.throws(() => service.coverage("alpha"), /Invalid permission-delegation state/);
      assert.throws(() => service.status(), /Invalid permission-delegation state/);
      assert.throws(() => service.delegateAll(request(), actor), /Invalid permission-delegation state/);
    }
    writeFileSync(f.file, stored);
    assert.equal(service.coverage("alpha").covered, true);
  } finally { f.cleanup(); }
});

test("an owner act on a workspace leaves the absent project of the same id that another workspace holds", () => {
  const f = fixture(["alpha", "beta", "gamma"]);
  try {
    const other = "other";
    f.groups.set([makeGroup("alpha", "Alpha", ["beta"]), makeGroup(other, "Other", ["alpha", "gamma"])]);
    const service = f.service();
    service.delegate(other, { ...request(), direction: "Other direction." }, actor);
    const away = f.config.projects.splice(f.config.projects.findIndex(project => project.id === "alpha"), 1)[0]!;

    assert.equal(service.delegate("alpha", { ...request(), direction: "Alpha direction." }, actor).view.workspaceId, "alpha");
    assert.equal(service.revoke("alpha", request(), actor).state, "not-delegated");
    f.config.projects.push(away);
    const returned = service.coverage("alpha");
    assert.equal(returned.covered && returned.workspaceId, other);
    assert.equal(returned.covered && returned.coverage.direction, "Other direction.");
    assert.equal(service.coverage("beta").covered, false);

    f.config.projects.splice(f.config.projects.indexOf(away), 1);
    assert.equal(service.revoke(other, request(), actor).state, "not-delegated");
    f.config.projects.push(away);
    assert.deepEqual(service.coverage("alpha"), { covered: false, projectId: "alpha", reason: "not-covered" });
  } finally { f.cleanup(); }
});

test("with the real group service, re-keying a namesake group keeps unique workspace ids and preserves remaining coverage", () => {
  const f = fixture();
  try {
    const { config, groups, service } = realGroups(f);
    const stored = groups.update("alpha", { requestId: randomUUID(), revision: 1, name: "Alpha Space" });
    const joined = groups.update("alpha", { requestId: randomUUID(), revision: stored.revision, repos: ["alpha", "beta"] });
    service.delegate("alpha", { ...request(), direction: "Keep narrow." }, actor);

    const rekeyed = groups.update("alpha", { requestId: randomUUID(), revision: joined.revision, repos: ["beta"] });
    assert.notEqual(rekeyed.id, "alpha");
    const ids = service.status().map(view => view.workspaceId);
    assert.equal(new Set(ids).size, ids.length);
    assert.deepEqual([...ids].sort(), ["alpha", rekeyed.id].sort());
    assert.deepEqual(service.coverage("alpha"), { covered: false, projectId: "alpha", reason: "not-covered" });

    const betaCoverage = service.coverage("beta");
    assert.equal(betaCoverage.covered, true);
    if (betaCoverage.covered) {
      assert.equal(betaCoverage.workspaceId, rekeyed.id);
      assert.equal(betaCoverage.coverage.direction, "Keep narrow.");
    }
    const alphaDelegated = service.delegate("alpha", { ...request(), direction: "Alpha only." }, actor);
    assert.equal(alphaDelegated.view.workspaceId, "alpha");
    assert.equal(alphaDelegated.view.state, "delegated");
    const renamedAlpha = groups.update("alpha", { requestId: randomUUID(), revision: 1, name: "Alpha Solo" });
    assert.notEqual(renamedAlpha.id, "alpha");
    const alphaAfterRename = service.coverage("alpha");
    assert.equal(alphaAfterRename.covered, true, "renaming an implicit checkout after its namesake id was tombstoned keeps coverage");
    if (alphaAfterRename.covered) {
      assert.equal(alphaAfterRename.workspaceId, renamedAlpha.id);
      assert.equal(alphaAfterRename.coverage.direction, "Alpha only.");
    }

    const restarted = new PermissionDelegationService(config, f.key, new ProjectGroupService(config, f.key, undefined, { git: () => undefined }));
    const restartedBeta = restarted.coverage("beta");
    assert.equal(restartedBeta.covered, true);
    if (restartedBeta.covered) {
      assert.equal(restartedBeta.workspaceId, rekeyed.id);
      assert.equal(restartedBeta.coverage.direction, "Keep narrow.");
    }
    const restartedAlpha = restarted.coverage("alpha");
    assert.equal(restartedAlpha.covered, true);
    if (restartedAlpha.covered) {
      assert.equal(restartedAlpha.workspaceId, renamedAlpha.id);
      assert.equal(restartedAlpha.coverage.direction, "Alpha only.");
    }
  } finally { f.cleanup(); }

  const fDirect = fixture();
  try {
    const { config, groups, service } = realGroups(fDirect);
    const direct = groups.update("alpha", { requestId: randomUUID(), revision: 1, repos: ["beta"] });
    assert.notEqual(direct.id, "alpha");
    const directIds = service.status().map(view => view.workspaceId);
    assert.equal(new Set(directIds).size, directIds.length);
    assert.equal(service.delegate("alpha", request(), actor).view.workspaceId, "alpha");
    assert.equal(service.coverage("beta").covered, false);

    groups.remove(direct.id, { requestId: randomUUID(), revision: direct.revision });
    service.delegate("alpha", { ...request(), direction: "Before leaving." }, actor);
    const away = config.projects.splice(config.projects.findIndex(project => project.id === "alpha"), 1)[0]!;
    const createdAway = groups.create({ requestId: randomUUID(), name: "Alpha", repos: ["beta"] });
    assert.equal(createdAway.id, "alpha");
    service.delegate("alpha", { ...request(), direction: "While away." }, actor);
    config.projects.push(away);
    const afterReturnIds = service.status().map(view => view.workspaceId);
    assert.equal(new Set(afterReturnIds).size, afterReturnIds.length);
    assert.deepEqual(service.coverage("alpha"), { covered: false, projectId: "alpha", reason: "not-covered" });
    const betaAfterReturn = service.coverage("beta");
    assert.equal(betaAfterReturn.covered, true);
    if (betaAfterReturn.covered) {
      assert.notEqual(betaAfterReturn.workspaceId, "alpha");
      assert.equal(betaAfterReturn.coverage.direction, "While away.");
    }
  } finally { fDirect.cleanup(); }
});

test("with the real group service, a coverage read writes no group state and fails closed while a group write is pending", () => {
  const f = fixture(["alpha", "late"]);
  try {
    const config = { ...f.config, sync: { homeDir: join(f.root, "home") }, teams: { workspaceDir: join(f.root, "workspace") } } as Config;
    const latePath = config.projects.find(project => project.id === "late")!.path;
    let lateRemote: string | undefined;
    let now = Date.UTC(2026, 10, 14, 12);
    let failWrites = false;
    const attempts: string[] = [];
    const groups = new ProjectGroupService(config, f.key, (file, key, scope, value) => {
      attempts.push(scope);
      if (failWrites) throw new Error("Persistence unavailable.");
      writeSealed(file, key, scope, value);
    }, { git: (cwd, args) => cwd === latePath && args.join(" ") === "config --get remote.origin.url" ? lateRemote : undefined, now: () => now });
    const service = new PermissionDelegationService(config, f.key, groups);
    assert.equal(service.delegate("alpha", request(), actor).view.state, "delegated");
    const files = ["state.sealed", "identities.sealed"].map(name => join(config.stateDir, "project-groups", name));
    const unchangedBy = (read: () => void) => {
      const bytes = files.map(file => existsSync(file) ? readFileSync(file) : undefined), tried = attempts.length;
      read();
      assert.deepEqual(files.map(file => existsSync(file) ? readFileSync(file) : undefined), bytes, "a coverage read leaves the group and identity files unchanged");
      assert.equal(attempts.length, tried, "a coverage read attempts no group write");
    };

    lateRemote = "https://github.com/example/late.git";
    now += 61_000;
    unchangedBy(() => {
      const coverage = service.coverage("alpha");
      assert.equal(coverage.covered && coverage.workspaceId, "alpha", "a checkout that became identifiable elsewhere leaves coverage in force");
    });
    const captured = attempts.length;
    groups.list();
    assert.deepEqual(attempts.slice(captured), ["checkout-identities", "project-groups"], "the next group read captures the checkout");
    assert.equal(service.coverage("alpha").covered, true);

    failWrites = true;
    assert.throws(() => groups.create({ requestId: randomUUID(), name: "Later", repos: ["late"] }), /Persistence unavailable/);
    failWrites = false;
    unchangedBy(() => assert.deepEqual(service.coverage("alpha"), { covered: false, projectId: "alpha", reason: "not-covered" }, "a pending group write fails coverage closed"));
    groups.list();
    assert.equal(attempts.at(-1), "project-groups", "the next group read retries the pending write");
    assert.equal(service.coverage("alpha").covered, true);
  } finally { f.cleanup(); }
});
