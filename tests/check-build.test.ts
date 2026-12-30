import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { runCheckBuild } from "../scripts/check-build.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const rootScripts = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")).scripts;
const workspaceScripts = JSON.parse(readFileSync(join(repo, "packages/attention/package.json"), "utf8")).scripts;
const libraries = ["attention", "remote", "tui"];
const runId = `iv-${"a".repeat(32)}`;
const workspaceStep = "node ../../step.cjs";

const step = `
const { appendFileSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { basename, join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const log = join(__dirname, "events");
const record = (event) => appendFileSync(log, event + "\\n");
const workspace = process.cwd() === __dirname ? "root" : basename(process.cwd());
const id = process.argv[2] === "-p" ? process.argv[3] :
  process.argv[2] ?? process.env.npm_lifecycle_event + ":" + workspace;
const options = JSON.parse(readFileSync(join(__dirname, "steps.json"), "utf8"))[id] ?? {};

async function execute() {
  if (options.hold) {
    process.on("SIGTERM", () => {
      record("term " + id);
      if (options.hold === "stop") process.exit(0);
    });
    writeFileSync(join(__dirname, id + ".pid"), String(process.pid));
  }
  record("start " + id);
  const deadline = Date.now() + 30000;
  for (const event of options.wait ?? []) {
    while (!readFileSync(log, "utf8").split("\\n").includes(event)) {
      if (Date.now() >= deadline) throw new Error(id + " timed out waiting for " + event);
      await delay(20);
    }
  }
  if (options.hold) {
    await delay(30000);
    throw new Error(id + " was never stopped");
  }
  if (options.signal) process.kill(process.pid, options.signal);
  if (id.startsWith("build:")) {
    mkdirSync("dist", { recursive: true });
    writeFileSync("dist/index.js", "");
    writeFileSync("dist/index.d.ts", "");
  }
  record("end " + id);
  process.exitCode = options.code ?? 0;
}
execute();
`;

function fixture(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "check-build-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "job", "t");
  const temp = join(base, "job", "x");
  const bin = join(base, "bin");
  for (const dir of [temp, bin, join(root, "scripts")]) mkdirSync(dir, { recursive: true });
  const npm = process.env.PATH?.split(delimiter).map((dir) => join(dir, "npm")).find((path) => existsSync(path));
  assert.ok(npm);
  symlinkSync(realpathSync(npm), join(bin, "npm"));
  symlinkSync(process.execPath, join(bin, "node"));
  symlinkSync("/bin/sh", join(bin, "sh"));
  const env = {
    ...process.env, PATH: bin, TMPDIR: temp, INFINITE_CHECK_RUN_ID: runId,
    npm_config_offline: "true", npm_config_audit: "false", npm_config_fund: "false",
    npm_config_script_shell: "/bin/sh", npm_config_update_notifier: "false",
  };
  function write(path: string, value: string | object) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, typeof value === "string" ? value : JSON.stringify(value));
  }
  function manifest(scripts: Record<string, string> = {}) {
    write("package.json", {
      name: "fixture", version: "1.0.0", private: true, workspaces: [join("packages", "*")],
      scripts: { ...rootScripts, ...scripts },
    });
  }
  function workspace(name: string, scripts: Record<string, unknown> = {}) {
    write(`packages/${name}/package.json`, {
      name: `@infinite/${name}`, version: "1.0.0", scripts: { ...workspaceScripts, ...scripts },
    });
    const config = `packages/${name}/tsconfig.json`;
    write(config, libraries.includes(name) ? readFileSync(join(repo, config), "utf8") : {});
    write(`packages/${name}/src/index.ts`, "export const ok = true;\n");
  }
  function run(command: string, ...args: string[]) {
    write("events", "");
    const result = spawnSync(command, args, { cwd: root, env, encoding: "utf8", timeout: 90_000 });
    assert.ifError(result.error);
    const output = result.stdout + result.stderr;
    const events = readFileSync(join(root, "events"), "utf8").split("\n").filter(Boolean);
    return { code: result.status, output, events };
  }
  function check(...args: string[]) {
    return run(process.execPath, "scripts/check-build.mjs", ...args);
  }
  function pass(...args: string[]) {
    const result = check(...args);
    assert.equal(result.code, 0, result.output);
    return result.events;
  }
  manifest();
  for (const name of [...libraries, "host"]) workspace(name);
  workspace("mobile", { typecheck: workspaceStep });
  copyFileSync(join(repo, "scripts/check-build.mjs"), join(root, "scripts/check-build.mjs"));
  write("tsconfig.base.json", readFileSync(join(repo, "tsconfig.base.json"), "utf8"));
  write("step.cjs", step);
  write("steps.json", {});
  write("scripts/cloud-npm.sh", [
    'if [ -f step.cjs ]; then exec node step.cjs; fi',
    'if [ "$2" = "--listFiles" ]; then echo "$PWD/src/index.ts"; fi',
    "exec node ../../step.cjs",
  ].join("\n"));
  write("scripts/check-file-size.mjs", 'process.argv[2] = "size"; await import("../step.cjs");');
  write("scripts/check-comments.mjs", 'process.argv[2] = "comments"; await import("../step.cjs");');
  write("node_modules/typescript/bin/tsc", 'require("../../../step.cjs");');
  const snapshot = join(base, "snapshot.json");
  const stamp = join(temp, `postinstall-libraries-${runId}.json`);
  return { root, env, snapshot, stamp, write, manifest, workspace, run, check, pass };
}

function before(events: string[], first: string, second: string) {
  const i = events.indexOf(first);
  assert.ok(i >= 0 && i < events.indexOf(second), `Expected ${first} before ${second} in ${events.join(", ")}`);
}

test("npm discovers an unnamed workspace and propagates its typecheck failure after the host build", (t) => {
  const f = fixture(t);
  f.write("packages/unnamed/package.json", { scripts: { typecheck: workspaceStep } });
  f.write("packages/empty/package.json", { name: "empty" });
  f.write("steps.json", { "typecheck:unnamed": { code: 17 } });
  const { code, events, output } = f.check();
  assert.equal(code, 17, output);
  before(events, "end build:host", "start typecheck:unnamed");
  assert.match(output, /--workspace=unnamed/);
});

test("discovery rejects non-string typechecks on required and additional workspaces", (t) => {
  const f = fixture(t);
  for (const name of ["host", "extra"]) {
    f.workspace(name, { typecheck: true });
    const { code, output } = f.check();
    assert.equal(code, 1, output);
    assert.match(output, new RegExp("invalid typecheck for @infinite/" + name, "i"));
    f.workspace(name);
  }
});

test("custom workspace commands and npm lifecycle hooks keep their separate typechecks", async (t) => {
  const f = fixture(t);
  f.workspace("attention", { build: workspaceStep });
  f.workspace("remote", { typecheck: workspaceStep, postbuild: workspaceStep });
  f.write("steps.json", { "build:attention": { wait: ["end postbuild:remote"] } });
  f.workspace("tui", { prebuild: workspaceStep, postbuild: workspaceStep });
  f.workspace("host", { pretypecheck: workspaceStep, posttypecheck: workspaceStep });
  assert.equal(await runCheckBuild({ root: f.root }), 0);
  const events = readFileSync(join(f.root, "events"), "utf8").split("\n");
  for (const name of [...libraries, "host"]) {
    before(events, `end build:${name}`, `start typecheck:${name}`);
  }
  before(events, "end build:attention", "start prebuild:tui");
  before(events, "end prebuild:tui", "start build:tui");
  before(events, "end build:tui", "start postbuild:tui");
  before(events, "end pretypecheck:host", "start typecheck:host");
  before(events, "end typecheck:host", "start posttypecheck:host");
});

test("root overrides and lifecycle hooks run through npm", (t) => {
  const f = fixture(t);
  f.manifest({
    pretypecheck: "node step.cjs", posttypecheck: "node step.cjs",
    "precheck:size": "node step.cjs", "postcheck:comments": "node step.cjs",
  });
  const events = f.pass();
  before(events, "end precheck:size:root", "start check:size:root");
  before(events, "end check:comments:root", "start postcheck:comments:root");
  for (const name of libraries) before(events, `end build:${name}`, "start pretypecheck:root");
  before(events, "end pretypecheck:root", "start typecheck:root");
  before(events, "end typecheck:root", "start posttypecheck:root");
  f.manifest({ typecheck: "node step.cjs custom" });
  const changed = f.pass();
  before(changed, "end build:tui", "start custom");
  assert.ok(!changed.includes("start typecheck:mobile"));
  f.manifest({ build: "node step.cjs custom-build" });
  before(f.pass(), "end custom-build", "start typecheck:root");
});

test("direct invocation uses the root compiler without tsc on PATH and respects the three job limit", (t) => {
  const f = fixture(t);
  const first = ["start comments", "start tsconfig.mcp-exact.json", "start build:attention"];
  f.write("steps.json", {
    comments: { wait: first },
    "tsconfig.mcp-exact.json": { wait: first },
    "build:attention": { wait: first },
    "build:tui": { wait: ["end typecheck:mobile", "end tsconfig.type-tests.json"] },
  });
  const events = f.pass();
  const active = new Set<string>();
  let peak = 0;
  for (const event of events) {
    const [action, id] = event.split(" ");
    if (id === "size") continue;
    if (action === "start") active.add(id);
    else assert.ok(active.delete(id), event);
    peak = Math.max(peak, active.size);
  }
  assert.equal(peak, 3, events.join(", "));
  assert.equal(active.size, 0);
  assert.ok(events.includes("end size"));
  assert.ok(events.includes("end tsconfig.mcp-exact.json"));
  for (const name of libraries) before(events, `end build:${name}`, "start build:host");
  for (const id of ["typecheck:mobile", "tsconfig.type-tests.json"]) {
    for (const name of ["attention", "remote"]) before(events, `end build:${name}`, `start ${id}`);
    before(events, `end ${id}`, "end build:tui");
  }
  for (const name of [...libraries, "host"]) assert.ok(!events.includes(`start typecheck:${name}`));
});

test("a missing npm executable produces a positive status and the failed command", (t) => {
  const f = fixture(t);
  f.env.PATH = f.root;
  const { code, output } = f.check("--postinstall");
  assert.equal(code, 1, output);
  assert.match(output, /npm run build -w @infinite\/\w+.*ENOENT/);
});

test("a signal stops admission, terminates npm descendants and kills an unresponsive sibling", (t) => {
  const f = fixture(t);
  f.write("steps.json", {
    "build:attention": { hold: "stop" },
    comments: { hold: "ignore" },
    "tsconfig.mcp-exact.json": { wait: ["start build:attention", "start comments"], signal: "SIGTERM" },
  });
  const { code, output, events } = f.check();
  assert.equal(code, 143, output);
  assert.match(output, /tsconfig\.mcp-exact\.json.*SIGTERM/);
  assert.ok(events.includes("term build:attention"));
  assert.ok(events.includes("term comments"));
  const pid = Number(readFileSync(join(f.root, "comments.pid"), "utf8"));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.ok(!events.some((event) => /^start build:(remote|tui|host)$/.test(event)));
});

test("only a matching cloud install with all three outputs can replace the library builds", (t) => {
  const f = fixture(t);
  const builds = (events: string[]) => events.filter((event) => /^end build:(attention|remote|tui)$/.test(event)).sort();
  const all = libraries.map((name) => `end build:${name}`);
  const install = f.pass("--postinstall");
  assert.deepEqual(builds(install), all);
  assert.equal(existsSync(f.stamp), false);
  writeFileSync(f.snapshot, "{}");
  assert.deepEqual(builds(f.pass("--postinstall")), all);
  assert.ok(existsSync(f.stamp));
  const reused = f.pass();
  assert.deepEqual(builds(reused), []);
  assert.ok(reused.includes("end build:host"));
  assert.ok(reused.includes("end typecheck:mobile"));
  f.write("packages/remote/tsconfig.json", { compilerOptions: { strict: true } });
  assert.deepEqual(builds(f.pass()), all);
  f.write("packages/remote/tsconfig.json", readFileSync(join(repo, "packages/remote/tsconfig.json"), "utf8"));
  assert.deepEqual(builds(f.pass()), all);
  assert.deepEqual(builds(f.pass("--postinstall")), all);
  assert.ok(existsSync(f.stamp));
  f.write("packages/attention/src/index.ts", "export const ok = false;\n");
  assert.deepEqual(builds(f.pass()), all);
  assert.deepEqual(builds(f.pass("--postinstall")), all);
  rmSync(join(f.root, "packages/tui/dist/index.d.ts"));
  assert.deepEqual(builds(f.pass()), all);
  assert.deepEqual(builds(f.pass("--postinstall")), all);
  f.write("scripts/cloud-npm.sh", `${readFileSync(join(f.root, "scripts/cloud-npm.sh"), "utf8")}\n`);
  assert.deepEqual(builds(f.pass()), all);
  assert.deepEqual(builds(f.pass("--postinstall")), all);
  assert.ok(existsSync(f.stamp));
  rmSync(join(f.root, "packages/tui/dist"), { recursive: true });
  assert.deepEqual(builds(f.pass()), all);
  f.write("scripts/cloud-npm.sh", "exec node ../../step.cjs");
  assert.deepEqual(builds(f.pass("--postinstall")), all);
  assert.deepEqual(builds(f.pass()), all);
});

function compilerFixture(t: TestContext) {
  const f = fixture(t);
  writeFileSync(f.snapshot, "{}");
  cpSync(join(repo, "node_modules/typescript"), join(f.root, "node_modules/compiler"), { recursive: true });
  const wrapper = readFileSync(join(f.root, "scripts/cloud-npm.sh"), "utf8");
  f.write("scripts/cloud-npm.sh", [
    'if [ "$npm_package_name" = "@infinite/attention" ]; then',
    '  shift',
    '  exec node ../../node_modules/compiler/bin/tsc -p tsconfig.json "$@"',
    'fi',
    wrapper,
  ].join("\n"));
  return f;
}

test("a changed declaration outside src invalidates the cloud build and exposes the type error", (t) => {
  const f = compilerFixture(t);
  f.write("packages/attention/src/index.ts", 'import type { Answer } from "../contract.js"; export const answer: Answer = 42;');
  f.write("packages/attention/contract.d.ts", "export type Answer = number;");
  f.pass("--postinstall");
  assert.ok(existsSync(f.stamp));
  f.write("packages/attention/contract.d.ts", "export type Answer = string;");
  const { code, output } = f.check();
  assert.notEqual(code, 0, output);
  assert.match(output, /TS2322/);
  const failed = f.check("--postinstall");
  assert.notEqual(failed.code, 0, failed.output);
  assert.match(failed.output, /TS2322/);
  assert.equal(existsSync(f.stamp), false);
});

for (const [name, source, initial, added] of [
  ["a higher-priority sibling", 'import type { Answer } from "../contract.js";',
    "packages/attention/contract.d.ts", "packages/attention/contract.ts"],
  ["a nearer package", 'import type { Answer } from "contract";',
    "node_modules/contract/index.d.ts", "packages/attention/node_modules/contract/index.d.ts"],
  ["a new ambient type", "type Answer = Flags extends { active: true } ? string : number;",
    "node_modules/@types/flags/index.d.ts", "node_modules/@types/extension/index.d.ts"],
]) {
  test(`adding ${name} invalidates the postinstall build`, (t) => {
    const f = compilerFixture(t);
    const ambient = initial.includes("@types/");
    f.write("packages/attention/src/index.ts", `${source} export const answer: Answer = 42;`);
    f.write(initial, ambient ? "interface Flags {}" : "export type Answer = number;");
    f.pass("--postinstall");
    assert.ok(existsSync(f.stamp));
    f.write(added, ambient ? "interface Flags { active: true; }" : "export type Answer = string;");
    const { code, output } = f.check();
    assert.notEqual(code, 0, output);
    assert.match(output, /TS2322/);
  });
}

test("a library TypeScript error fails an offline npm ci before it can publish the stamp", (t) => {
  const f = fixture(t);
  writeFileSync(f.snapshot, "{}");
  const compiler = join(repo, "node_modules/typescript/bin/tsc");
  f.workspace("attention", { build: `node "${compiler}" -p tsconfig.json` });
  f.write("packages/attention/tsconfig.json", {
    compilerOptions: { types: [], skipLibCheck: true, outDir: "dist" }, files: ["broken.ts"],
  });
  f.write("packages/attention/broken.ts", 'const value: string = 1;');
  const lock = f.run("npm", "install", "--package-lock-only", "--ignore-scripts");
  assert.equal(lock.code, 0, lock.output);
  const { code, output, events } = f.run("npm", "ci");
  assert.equal(code, 2, output);
  assert.match(output, /TS2322/);
  assert.equal(existsSync(f.stamp), false);
  assert.ok(!events.includes("start build:host"));
});
