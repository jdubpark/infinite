import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addProjectSchema } from "../packages/host/src/project-setup.js";
import { detectedProjectConfig } from "../packages/host/src/repo-init-config.js";
import { git, setupFixture } from "./project-setup-fixture.js";

const REPOSITORY = "example/product";
const refused = (code: string) => (error: { code?: string }) => error.code === code;

test("adding a GitHub repository clones its default branch, detects its commands, and answers a repeat with the same project after a restart", async () => {
  const f = setupFixture();
  try {
    const head = f.publish(REPOSITORY, { "package.json": JSON.stringify({ scripts: { check: "node check.js" } }), "package-lock.json": "{}" }, "trunk");
    f.remoteOverrides.product = f.originOf(REPOSITORY);
    const host = f.boot();
    const added = await host.setup().add({ repository: REPOSITORY }, "owner");
    assert.ok(added.state === "ready");
    assert.deepEqual([added.created, added.id, added.name, added.baseBranch], [true, "product", REPOSITORY, "trunk"]);
    assert.deepEqual([added.team?.setup, added.team?.checks], [{ command: "npm", args: ["ci"] }, [{ command: "npm", args: ["run", "check"] }]]);
    assert.equal(added.team?.permissions?.mode, "coordinator");
    assert.equal(added.team?.delivery, undefined);
    assert.equal(added.source.appliedHead, head);
    assert.equal(git(join(f.home, REPOSITORY), "rev-parse", "HEAD"), head);
    assert.equal(git(join(f.home, REPOSITORY), "status", "--porcelain"), "");

    const restarted = f.boot();
    const again = await restarted.setup().add({ repository: "Example/Product", path: "elsewhere/product" }, "owner");
    assert.ok(again.state === "ready");
    assert.deepEqual([again.created, again.id, restarted.config.projects.length], [false, "product", 1]);
    await assert.rejects(restarted.setup().add({ repository: REPOSITORY, baseBranch: "other" }, "owner"), refused("project-follows-other-branch"));
  } finally { f.close(); }
});

test("a repository the host cannot use leaves no project, and the same request works once GitHub allows it", async () => {
  const f = setupFixture();
  try {
    const host = f.boot(), setup = host.setup();
    f.remoteOverrides.product = join(f.root, "repository not found");
    await assert.rejects(setup.add({ repository: REPOSITORY }, "owner"), refused("github-access-required"));
    assert.deepEqual(host.config.projects, []);

    git(f.root, "init", "--bare", "--initial-branch=main", join(f.root, "empty.git"));
    f.remoteOverrides.product = join(f.root, "empty.git");
    await assert.rejects(setup.add({ repository: REPOSITORY }, "owner"), refused("github-empty"));
    f.publish(REPOSITORY, { "README.md": "hello\n" });
    f.remoteOverrides.product = f.originOf(REPOSITORY);
    await assert.rejects(setup.add({ repository: REPOSITORY, baseBranch: "missing" }, "owner"), refused("github-branch-missing"));
    assert.deepEqual(host.config.projects, []);
    assert.deepEqual(f.boot().config.projects, []);

    const added = await setup.add({ repository: REPOSITORY, delivery: "pr" }, "owner");
    assert.ok(added.state === "ready" && added.created);
    assert.deepEqual([added.team?.checks, added.team?.establishChecks], [[], true]);
    assert.deepEqual(added.team?.delivery, { mode: "pr", repository: REPOSITORY, baseBranch: "main" });
  } finally { f.close(); }
});

test("a folder that holds other work is refused and left as it was", async () => {
  const f = setupFixture();
  try {
    f.publish(REPOSITORY, { "README.md": "hello\n" });
    f.remoteOverrides.product = f.originOf(REPOSITORY);
    const folder = join(f.home, REPOSITORY);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "notes.txt"), "mine\n");
    const host = f.boot();
    await assert.rejects(host.setup().add({ repository: REPOSITORY }, "owner"), refused("project-path-in-use"));
    git(folder, "init", "--initial-branch=main");
    git(folder, "add", "--all");
    git(folder, "commit", "-m", "Mine");
    const mine = git(folder, "rev-parse", "HEAD");
    await assert.rejects(host.setup().add({ repository: REPOSITORY }, "owner"), refused("project-path-in-use"));
    assert.equal(git(folder, "rev-parse", "HEAD"), mine);
    assert.equal(readFileSync(join(folder, "notes.txt"), "utf8"), "mine\n");
    assert.equal(existsSync(join(folder, "README.md")), false);
    git(folder, "update-ref", "refs/remotes/origin/main", mine);
    await assert.rejects(host.setup().add({ repository: REPOSITORY }, "owner"), refused("project-path-in-use"));
    assert.equal(git(folder, "rev-parse", "refs/remotes/origin/main"), mine);
    git(folder, "checkout", "--quiet", "--orphan", "unborn");
    await assert.rejects(host.setup().add({ repository: REPOSITORY }, "owner"), refused("project-path-in-use"));
    assert.equal(git(folder, "symbolic-ref", "HEAD"), "refs/heads/unborn");
    assert.deepEqual(host.config.projects, []);
  } finally { f.close(); }
});

test("a slow clone answers that it is still adding, and requests made meanwhile join it", async () => {
  const f = setupFixture();
  try {
    f.publish(REPOSITORY, { "README.md": "hello\n" });
    f.remoteOverrides.product = f.originOf(REPOSITORY);
    const host = f.boot();
    let release!: () => void, enrolled = 0;
    const held = new Promise<void>(resolve => { release = resolve; });
    const setup = host.setup({ enroll: async (id, body, device) => { enrolled += 1; await held; return host.enroll(id, body, device); } });
    assert.deepEqual(await setup.add({ repository: REPOSITORY }, "owner", 10), { state: "adding", repository: REPOSITORY });
    const joined = setup.add({ repository: REPOSITORY.toUpperCase() }, "owner");
    release();
    const reply = await joined;
    assert.ok(reply.state === "ready");
    assert.deepEqual([enrolled, host.config.projects.length], [1, 1]);
  } finally { f.close(); }
});

test("a request with different options waits for the running one and is judged on its own", async () => {
  const f = setupFixture();
  try {
    f.publish(REPOSITORY, { "README.md": "hello\n" });
    f.remoteOverrides.product = f.originOf(REPOSITORY);
    const setup = f.boot().setup();
    const [first, second] = await Promise.allSettled([setup.add({ repository: REPOSITORY }, "owner"), setup.add({ repository: REPOSITORY, baseBranch: "dev" }, "owner")]);
    assert.equal(first.status, "fulfilled");
    assert.equal(second.status === "rejected" && (second.reason as { code?: string }).code, "project-follows-other-branch");
  } finally { f.close(); }
});

test("a forgotten project is cloned again when its folder is gone, and keeps its settings", async () => {
  const f = setupFixture();
  try {
    const head = f.publish(REPOSITORY, { "README.md": "hello\n" });
    f.remoteOverrides.product = f.originOf(REPOSITORY);
    const host = f.boot();
    await host.setup().add({ repository: REPOSITORY, delivery: "pr" }, "owner");
    host.projects.forget("product");
    rmSync(join(f.home, REPOSITORY), { recursive: true });
    const again = await host.setup().add({ repository: REPOSITORY }, "owner");
    assert.ok(again.state === "ready");
    assert.deepEqual([again.source.appliedHead, again.team?.delivery?.mode], [head, "pr"]);
    assert.equal(git(join(f.home, REPOSITORY), "rev-parse", "HEAD"), head);
  } finally { f.close(); }
});

test("a failed add keeps a project the owner configured and removes only its own clone", async () => {
  const f = setupFixture();
  try {
    f.publish(REPOSITORY, { "README.md": "hello\n" });
    f.remoteOverrides.owned = join(f.root, "repository not found");
    f.configured.push({ id: "owned", name: "owned", path: join(f.home, "owned") });
    mkdirSync(join(f.home, "owned"));
    const host = f.boot();
    await assert.rejects(host.setup().add({ repository: REPOSITORY, path: "owned" }, "owner"), refused("github-access-required"));
    assert.deepEqual(host.config.projects.map(project => project.id), ["owned"]);

    f.remoteOverrides.product = f.originOf(REPOSITORY);
    const heldAt: string[][] = [], forget = host.projects.forget.bind(host.projects);
    host.projects.forget = id => { heldAt.push([...host.held]); return forget(id); };
    const setup = host.setup({ enroll: async () => { heldAt.push([...host.held]); throw new Error("refused"); } });
    await assert.rejects(setup.add({ repository: REPOSITORY }, "owner"), /refused/);
    assert.equal(existsSync(join(f.home, REPOSITORY)), false);
    assert.deepEqual([...heldAt, [...host.held]], [["product"], ["product"], []], "sessions stay blocked until the clone and registration are gone");
    assert.deepEqual(host.config.projects.map(project => project.id), ["owned"]);
  } finally { f.close(); }
});

test("a project that finished survives a leftover journal entry and an add that loses to another enrollment", async () => {
  const f = setupFixture();
  try {
    f.publish(REPOSITORY, { "README.md": "hello\n" });
    f.remoteOverrides.product = f.originOf(REPOSITORY);
    const host = f.boot();
    const setup = host.setup({ enroll: async (id, body, device) => { await host.enroll(id, body, device); throw new Error("lost the answer"); } });
    await assert.rejects(setup.add({ repository: REPOSITORY }, "owner"), /lost the answer/);
    assert.deepEqual(host.config.projects.map(project => project.id), ["product"]);
    host.journal.begin(REPOSITORY);
    const restarted = f.boot();
    const again = await restarted.setup().add({ repository: REPOSITORY }, "owner");
    assert.deepEqual([again.state === "ready" && again.created, restarted.config.projects.length], [false, 1]);
  } finally { f.close(); }
});

test("a failed add keeps its clone when files appeared in it", async () => {
  const f = setupFixture();
  try {
    f.publish(REPOSITORY, { "README.md": "hello\n", ".gitignore": ".env\n" });
    f.remoteOverrides.product = f.originOf(REPOSITORY);
    const host = f.boot(), kept = join(f.home, REPOSITORY, ".env");
    const setup = host.setup({ enroll: async () => { writeFileSync(kept, "TOKEN=placeholder\n"); throw new Error("refused"); } });
    await assert.rejects(setup.add({ repository: REPOSITORY }, "owner"), /refused/);
    assert.equal(readFileSync(kept, "utf8"), "TOKEN=placeholder\n");
    assert.deepEqual(host.config.projects, []);
  } finally { f.close(); }
});

test("a requested folder stays below the home directory and outside Git metadata", () => {
  for (const path of ["../other", "/srv/product", "work/product/.git/hooks", "work/.GIT"])
    assert.equal(addProjectSchema.safeParse({ repository: REPOSITORY, path }).success, false, path);
  assert.equal(addProjectSchema.safeParse({ repository: REPOSITORY, path: "work/product" }).success, true);
});

test("command detection prefers a declared check and never guesses from an unusable manifest", () => {
  const cases: [Record<string, string>, unknown][] = [
    [{ "package.json": '{"scripts":{"test":"node --test"}}', "pnpm-lock.yaml": "" }, { setup: { command: "pnpm", args: ["install", "--frozen-lockfile"] }, checks: [{ command: "pnpm", args: ["run", "test"] }] }],
    [{ "package.json": '{"packageManager":"yarn@4.1.0","scripts":{"check":"tsc"}}', "yarn.lock": "" }, { setup: { command: "yarn", args: ["install", "--immutable"] }, checks: [{ command: "yarn", args: ["run", "check"] }] }],
    [{ "package.json": '{"scripts":{"test":"echo \\"Error: no test specified\\" && exit 1"}}' }, { checks: [], establishChecks: true }],
    [{ "package.json": '{"scripts":{"test":"node --test"}}', Makefile: "check: build\n\ttrue\n" }, { checks: [{ command: "make", args: ["check"] }] }],
    [{ Makefile: "test := 1\nall:\n\ttrue\n", "Cargo.toml": "" }, { checks: [{ command: "cargo", args: ["test"] }] }],
    [{ "package.json": '{"scripts":{"check":"tsc"}}', "pnpm-lock.yaml": "#".repeat(1_500_000) }, { setup: { command: "pnpm", args: ["install", "--frozen-lockfile"] }, checks: [{ command: "pnpm", args: ["run", "check"] }] }],
    [{ "go.mod": "module example\n" }, { checks: [{ command: "go", args: ["test", "./..."] }] }],
    [{ "package.json": "not json", "package-lock.json": "{}" }, { checks: [], establishChecks: true }],
  ];
  for (const [files, expected] of cases) {
    const root = mkdtempSync(join(tmpdir(), "infinite-detect-"));
    try {
      for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
      assert.deepEqual(detectedProjectConfig(root), expected, Object.keys(files).join(", "));
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
  const root = mkdtempSync(join(tmpdir(), "infinite-detect-"));
  try {
    writeFileSync(join(root, "outside.json"), '{"scripts":{"check":"true"}}');
    symlinkSync(join(root, "outside.json"), join(root, "package.json"));
    assert.deepEqual(detectedProjectConfig(root), { checks: [], establishChecks: true });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
