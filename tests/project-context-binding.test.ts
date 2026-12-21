import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ProjectContexts } from "../packages/host/src/project-context.js";
import { intakeConfigSchema } from "../packages/host/src/intake-types.js";
import type { Project } from "../packages/host/src/types.js";
import { startHost } from "./helpers.js";

const REFUSAL = "This project was re-enrolled. Your draft was not saved.";

function setup(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "project-context-binding-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "checkout"), other = join(root, "other-checkout"), stateDir = join(root, "state");
  mkdirSync(path);
  mkdirSync(other);
  const key = randomBytes(32);
  const project: Project = { id: "repo", name: "Repo", path, source: { mode: "github", repository: "example/repo-a", baseBranch: "main" } };
  const config = { stateDir, projects: [project], intake: undefined };
  const sealed = (name: string) => join(stateDir, name);
  return { root, path, other, stateDir, key, project, config, sealed, fresh: () => new ProjectContexts(config, key) };
}

const refused = (status: number, code: string) => (error: unknown) => {
  assert.equal((error as { status?: number }).status, status);
  assert.equal((error as { code?: string }).code, code);
  assert.equal((error as Error).message, REFUSAL);
  return true;
};

test("bindingId is opaque, stable, and accepted by a matching save", t => {
  const s = setup(t);
  const contexts = s.fresh();
  const first = contexts.context("repo").bindingId;
  assert.match(first, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(!first.includes(realpathSync(s.path)) && !first.includes("repo-a"));
  assert.equal(contexts.context("repo").bindingId, first);
  assert.equal(s.fresh().context("repo").bindingId, first, "a restart with the same state and key keeps the ID");
  const saved = contexts.setContext("repo", "first", 0, first);
  assert.equal(saved.version, 1);
  assert.equal(saved.bindingId, first);
});

test("bindingId changes with the repository, the root, and each enrollment generation", t => {
  const s = setup(t);
  const contexts = s.fresh();
  const original = contexts.context("repo").bindingId;

  s.project.source = { mode: "github", repository: "example/repo-b", baseBranch: "main" };
  const repository = contexts.context("repo").bindingId;
  assert.notEqual(repository, original);
  s.project.source = { mode: "github", repository: "example/repo-a", baseBranch: "main" };
  assert.equal(contexts.context("repo").bindingId, original);

  s.project.path = s.other;
  assert.notEqual(contexts.context("repo").bindingId, original);
  s.project.path = s.path;

  rmSync(s.sealed("project-context-company.sealed"));
  const company = s.fresh().context("repo").bindingId;
  assert.notEqual(company, original);

  rmSync(s.sealed("project-context-projects/repo.sealed"));
  assert.notEqual(s.fresh().context("repo").bindingId, company);
});

test("a save from before a re-enrollment at the same version is refused without writing", t => {
  const s = setup(t);
  const contexts = s.fresh();
  const oldId = contexts.context("repo").bindingId;
  contexts.setContext("repo", "repo-a text", 0, oldId);
  const files = ["contexts/repo.sealed", "project-context-company.sealed", "project-context-projects/repo.sealed"].map(name => s.sealed(name));
  const before = files.map(file => readFileSync(file));

  s.project.source = { mode: "github", repository: "example/repo-b", baseBranch: "main" };
  assert.throws(() => contexts.setContext("repo", "draft", 1, oldId), refused(409, "context-binding-changed"));
  assert.deepEqual(files.map(file => readFileSync(file)), before);

  s.project.source = { mode: "github", repository: "example/repo-a", baseBranch: "main" };
  const back = contexts.context("repo");
  assert.equal(back.text, "repo-a text");
  assert.equal(back.version, 1);
});

test("a pending generation is refused before any enrollment file is written", t => {
  const s = setup(t);
  const contexts = s.fresh();
  const added: Project = { id: "added", name: "Added", path: s.other, source: { mode: "github", repository: "example/added", baseBranch: "main" } };
  s.config.projects.push(added);
  assert.throws(() => contexts.setContext("added", "x", 0, "stale"), refused(409, "context-binding-changed"));
  assert.equal(existsSync(s.sealed("project-context-projects/added.sealed")), false);
  assert.equal(existsSync(s.sealed("contexts/added.sealed")), false);
  const read = contexts.context("added");
  assert.equal(contexts.setContext("added", "x", 0, read.bindingId).version, 1);
});

test("an unverified enrollment still returns 403, and its bindingId follows the pin", t => {
  const s = setup(t);
  const intake = intakeConfigSchema.parse({
    linear: { teamIds: [randomUUID()], creatorId: randomUUID(), label: "work" },
    mission: { groupId: "workspace" },
    slack: {
      teamId: "T000", ownerUserId: "U000", appTokenFile: join(s.root, "app"), botTokenFile: join(s.root, "bot"),
      organizationScope: { workspaces: [{ projectId: "repo", path: s.path, repository: "example/repo-a" }] },
    },
  });
  const contexts = new ProjectContexts({ ...s.config, intake }, s.key, () => new Map());
  const first = contexts.context("repo");
  assert.equal("binding" in first ? first.binding : undefined, "review-required");
  intake.slack!.organizationScope!.workspaces![0]!.repository = "example/repo-b";
  const second = contexts.context("repo");
  assert.notEqual(second.bindingId, first.bindingId);
  assert.throws(() => contexts.setContext("repo", "x", 0, second.bindingId), (error: unknown) => {
    assert.equal((error as { status?: number }).status, 403);
    assert.match((error as Error).message, /enrollment could not be verified/);
    return true;
  });
});

test("HTTP save requires the binding ID and keeps the version conflict message", { timeout: 30000 }, async () => {
  const host = await startHost();
  try {
    const missing = await host.fetchApi("/projects/rehearsal/context", "owner", { text: "x", expectedVersion: 0 }, {}, "PUT");
    assert.equal(missing.status, 400);
    assert.equal(missing.body.error, "Invalid request");
    assert.equal((await host.fetchApi("/projects/rehearsal/context")).body.version, 0);

    const read = await host.fetchApi("/projects/rehearsal/context");
    assert.equal(typeof read.body.bindingId, "string");
    const ok = await host.fetchApi("/projects/rehearsal/context", "owner", { text: "one", expectedVersion: 0, expectedBindingId: read.body.bindingId }, {}, "PUT");
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.version, 1);
    assert.equal(ok.body.bindingId, read.body.bindingId);

    const stale = await host.fetchApi("/projects/rehearsal/context", "owner", { text: "two", expectedVersion: 0, expectedBindingId: read.body.bindingId }, {}, "PUT");
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error, "Context changed on another device. Reload before saving.");
    assert.equal(stale.body.code, undefined);
  } finally { await host.stop(); }
});

test("HTTP save is refused with a code after the repository is re-enrolled", { timeout: 30000 }, async () => {
  const host = await startHost();
  const configFile = join(host.root, "config.json");
  const configure = async (repository: string) => {
    await host.stopApi();
    const config = JSON.parse(readFileSync(configFile, "utf8"));
    config.projects[0].source = { mode: "github", repository, baseBranch: "main" };
    writeFileSync(configFile, JSON.stringify(config));
    await host.start();
  };
  try {
    await configure("example/original");
    const first = await host.fetchApi("/projects/rehearsal/context");
    const saved = await host.fetchApi("/projects/rehearsal/context", "owner", { text: "original note", expectedVersion: 0, expectedBindingId: first.body.bindingId }, {}, "PUT");
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const opened = await host.fetchApi("/projects/rehearsal/context");

    await configure("example/replacement");
    const after = await host.fetchApi("/projects/rehearsal/context");
    assert.notEqual(after.body.bindingId, opened.body.bindingId);
    const refusedSave = await host.fetchApi("/projects/rehearsal/context", "owner", { text: "draft", expectedVersion: after.body.version, expectedBindingId: opened.body.bindingId }, {}, "PUT");
    assert.equal(refusedSave.status, 409);
    assert.equal(refusedSave.body.code, "context-binding-changed");
    assert.equal(refusedSave.body.error, REFUSAL);
    assert.equal((await host.fetchApi("/projects/rehearsal/context")).body.version, after.body.version);
  } finally { await host.stop(); }
});
