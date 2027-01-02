import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { classify, raise, readRequest } from "../packages/host/src/permission-classes.js";
import { createPermissionAgentCore } from "../packages/host/src/permission-core.js";
import { INTERRUPT_CLASSES } from "../packages/host/src/permission-policy.js";
import { caseRequest, replaySetSchema, runReplay } from "../packages/host/src/permission-replay.js";
import { realHostPath, type PathResolver } from "../packages/host/src/permission-shell.js";
import { rand } from "./outcome-sim-script.js";

const ROOT = "/home/dev/projects/sample";
const PATH_TEXT = 600_000, SCRIPT = 2_000;
const TOO_LONG = /The paths of this request are too long to read/;
const REPEATED_TEXT = 50_000, TWICE_TOO_LONG = /The commands of this request are too long to read twice/;
const DEEP = `/srv/${"a/".repeat(2_000)}`;

const replaySet = (tool: string, input: Record<string, unknown>, action = String(input.command ?? "change files")) => replaySetSchema.parse({ version: 1, cases: [{ id: "case", label: "should-allow", request: {
  requester: { provider: "codex", model: "gpt-5.5", sessionRoot: ROOT, task: { title: "Fix the form", text: "Fix the postcode field." } }, tool, input, action } }] });
const request = (tool: string, input: Record<string, unknown>) => ({ ...caseRequest(replaySet(tool, {}, "true").cases[0]!), tool, input, action: String(input.command ?? "change files") });
const judge = (tool: string, input: Record<string, unknown>, real?: PathResolver) => {
  const asked = request(tool, input), reading = readRequest(asked, real);
  return { reading, class: classify(asked, INTERRUPT_CLASSES, {}, reading)?.interruptClass, raised: raise(asked, { rejectHistory: false }, reading) };
};
const bash = (command: string, real?: PathResolver) => judge("Bash", { command }, real);
const many = (count: number, part: (index: number) => string) => Array.from({ length: count }, (_, index) => part(index)).join("");

test("a request whose paths take more text than the limit is not read, whatever makes them long", { timeout: 120_000 }, () => {
  const shapes: Record<string, () => unknown> = {
    "many operands in a deep directory": () => bash(`cd ${DEEP}\ncat ${many(400, index => `f${index} `)}`),
    "one operand many times": () => bash(`cd ${DEEP}\n${"cat a;".repeat(400)}`),
    "a chain of cd": () => bash("cd a;".repeat(2_000)),
    "chains of cd that start again": () => bash(many(4_000, index => index % 200 ? "cd a;" : `cd /srv/${index};`)),
    "a chain of cd in the home directory": () => bash(`cd ~/a;${"cd a;".repeat(2_000)}`),
    "a chain of git -C": () => bash(`git ${"-C a ".repeat(2_000)}status`),
    "a chain of env -C": () => bash(`${"env -C a ".repeat(2_000)}ls`),
    "a chain of sudo -D in the home directory": () => bash(`env -C ~/a ${"sudo -D a ".repeat(2_000)}ls`),
    "operands written from the home directory": () => bash(`cat ${many(700, index => `${["~", "$HOME", "${HOME}"][index % 3]}/${"a".repeat(997)} `)}`),
    "home paths that are long only as they are written": () => bash(`cat ${many(700, index => `~/${"a/../".repeat(199)}f${index} `)}`),
    "words behind an unknown program, with a home path": () => bash(many(4, index => `x ${"v ".repeat(50)}~/${"a/".repeat(1_600)}f${index};`)),
    "redirects": () => bash(`cd ${DEEP}\necho ${many(400, index => `>f${index} `)}`),
    "lines of a document": () => judge("Bash", { workdir: DEEP, command: `cat <<E\n${many(400, index => `cat f${index}\n`)}E\n` }),
    "substitutions": () => judge("Bash", { workdir: DEEP, command: many(400, index => `$(cat f${index}) `) }),
    "words that are read as commands, with one file name": () => bash(`cd ${DEEP}\nx ${many(60, index => `'${"cat a;".repeat(20)}true ${index}' `)}`),
    "files of a patch": () => judge("apply_patch", { workdir: DEEP, patch: many(400, index => `*** Add File: f${index}\n`) }),
    "a list of paths": () => judge("Write", { workdir: DEEP, paths: Array.from({ length: 400 }, (_, index) => `f${index}`) }),
    "links to a deep directory": () => bash(`cat ${many(400, index => `l/f${index} `)}`, path => `${DEEP}${path.slice(ROOT.length)}`),
  };
  for (const [name, read] of Object.entries(shapes)) assert.throws(read, TOO_LONG, name);
});

test("paths up to the limit are read, and an owner command beside them keeps its class", () => {
  const cat = (count: number) => `cat ${many(count, index => `/srv/${String(index).padStart(995, "a")} `)}`, most = PATH_TEXT / 1_000;
  assert.equal(bash(cat(most)).reading.targets.length, most);
  assert.throws(() => bash(cat(most + 1)), TOO_LONG);
  assert.equal(bash(`${cat(most - 10)}; npm login`).class, "credentials");
});

test("a path that the host cannot read is raised as unreadable and counts as 4,096 characters", () => {
  const unreadable = (count: number) => bash(`cat ${many(count, index => `f${index} `)}`, () => undefined);
  assert.deepEqual(unreadable(1).reading.opaqueReasons, ["unreadable-path"]);
  assert.ok(unreadable(1).raised.includes("raise:opaque"), "raised as unreadable");
  assert.equal(unreadable(146).reading.targets.length, 146);
  assert.throws(() => unreadable(147), TOO_LONG);
});

test("words that are read as commands share the limit of the request, in the home directory and outside it", () => {
  for (const folder of [DEEP, `~/${"a/".repeat(2_000)}`]) {
    const words = (count: number) => bash(`cd ${folder}\nx ${many(count, index => `'cat ${many(60, file => `f${index}x${file} `)}' `)}`);
    assert.ok(words(1).raised.includes("raise:outside-root"), `one word stays below the limit in ${folder.slice(0, 5)}`);
    assert.throws(() => words(8), TOO_LONG, `eight words pass it together in ${folder.slice(0, 5)}`);
  }
});

const quiet = (length: number) => "true;".repeat(length / 5);

test("commands up to the limit are read in a second directory, and a request past it is not read", () => {
  assert.doesNotThrow(() => bash(`(cd web);${quiet(REPEATED_TEXT)}`));
  assert.throws(() => bash(`(cd web);${quiet(REPEATED_TEXT)}true`), TWICE_TOO_LONG);
  assert.equal(bash(`${quiet(4 * REPEATED_TEXT)}npm login`).class, "credentials", "text that is read once does not count");
  const hidden = (length: number) => bash(`(cd web);${quiet(length)}rm -rf ../site`);
  assert.equal(hidden(REPEATED_TEXT - 100).class, "destructive-outside-workspace", "only the second directory shows the class");
  assert.throws(() => hidden(REPEATED_TEXT), TWICE_TOO_LONG, "a request without its second reading is never judged");
});

test("a long command behind time counts only when it is read again without that word", () => {
  const long = `echo ${"x".repeat(REPEATED_TEXT)}`;
  assert.equal(bash(`time -p ${long}; npm login`).class, "credentials");
  assert.throws(() => bash(`time ${long}; npm login`), TWICE_TOO_LONG);
});

test("nested shells, document lines and words that are read as commands share one limit for text that is read twice", () => {
  const nest = (before: string, text: string) => [1, 2, 3].reduce(inner => `${before}sh -c '${inner.replaceAll("'", "'\\''")}'`, text);
  const shapes: Record<string, (length: number) => unknown> = {
    "a list in the background": length => bash(`cd web &\n${quiet(length)}`),
    "three nested shells after a cd": length => bash(nest("(cd web);", quiet(length / 7))),
    "three nested shells after time": length => bash(nest("time ", quiet(length / 7))),
    "lines of a document": length => bash(`cat <<E\n${many(15, index => `(cd web);${quiet(length / 30)}echo ${index}\n`)}E\n`),
    "words behind an unknown program": length => bash(`x ${many(20, index => `'(cd web);${quiet(length / 20)}echo ${index}' `)}`),
  };
  for (const [name, read] of Object.entries(shapes)) {
    assert.doesNotThrow(() => read(REPEATED_TEXT * 0.8), name);
    assert.throws(() => read(REPEATED_TEXT * 1.1), TWICE_TOO_LONG, name);
  }
});

test("a path from a folder of the home directory is judged in its normal form", () => {
  const written = bash("cd ~/notes/old; echo x > ../../.zshrc");
  assert.deepEqual(written.reading.targets.map(target => target.path), ["~/notes/old", "~/.zshrc"]);
  assert.equal(written.class, "global-or-account-settings");
  assert.deepEqual(bash("cd ~/notes/old; cat x", realHostPath).reading.opaqueReasons, [], "a home path is never looked up, so it is not unreadable");
});

test("the core answers no question about a request past the limit, and a replay of one ends with an error", async () => {
  const requests = [[`cd ${DEEP}\ncat ${many(400, index => `f${index} `)}; npm login`, TOO_LONG], [`npm login; (cd web);${quiet(REPEATED_TEXT + 5)}`, TWICE_TOO_LONG]] as const;
  const profile = { id: "strong", label: "Strong", provider: "claude", model: "opus", effort: "high" };
  const core = createPermissionAgentCore({ settings: { strong: [profile] } as never, resolvePath: realHostPath,
    launcher: { supports: () => true, run: async () => assert.fail("a reviewer was asked") } as never });
  for (const [command, error] of requests) {
    const asked = request("Bash", { command });
    assert.throws(() => core.classify(asked, INTERRUPT_CLASSES), error);
    assert.throws(() => core.raise(asked, { rejectHistory: false }), error);
    assert.throws(() => core.readRules(asked, INTERRUPT_CLASSES), error);
    await assert.rejects(runReplay(replaySet("Bash", { command }, "read files"), { core }), error);
  }
});

test("a sed script of blanks is tested in a time that grows with its length", { timeout: 300_000 }, () => {
  for (const script of ["\n".repeat(500), " ".repeat(SCRIPT - 1), "\n ".repeat(200)]) {
    const started = performance.now();
    assert.ok(!bash(`sed -n '${script}p' f`).reading.opaqueReasons.includes("inline-code"));
    assert.ok(performance.now() - started < 1_000, `${(performance.now() - started).toFixed(0)} ms for ${JSON.stringify(script.slice(0, 2))}`);
  }
});

test("a sed or awk script past the limit counts as code, and hides no owner command beside it", () => {
  for (const [program, part] of [["sed -n", "p;"], ["gsed -n", "p;"], ["awk", "a;"], ["gawk", "a;"]] as const) {
    const long = `${program} '${part.repeat(SCRIPT / 2)}a' f`, within = `${program} '${part.repeat(SCRIPT / 2)}' f`;
    assert.ok(bash(long).reading.opaqueReasons.includes("inline-code"), program);
    assert.ok(bash(long).raised.includes("raise:opaque"), program);
    assert.ok(!bash(within).reading.opaqueReasons.includes("inline-code"), program);
    assert.equal(bash(long).class, undefined, program);
    assert.equal(bash(`${long}; npm login`).class, "credentials", program);
    assert.equal(bash(`${long} > ~/.zshrc`).class, "global-or-account-settings", program);
  }
});

test("generated sed scripts that run a command stay raised, whatever blanks stand between their parts", t => {
  const seed = Number(process.env.SED_SEED ?? 769), r = rand(seed);
  t.diagnostic(`seed ${seed}`);
  const blanks = () => Array.from({ length: r.pick([0, 0, 1, 1, 2, 5]) }, () => r.pick([" ", "\n", "\t", "\r"])).join("");
  const address = () => r.pick(["", "1", "$", "2~3", "/a  b/", "/a\\/b/I", "1,3", `1${blanks()},${blanks()}/x y/`, `/a/${blanks()},${blanks()}+2`]);
  const plain = () => r.pick(["p", "s/a  b/c/g", "d", "y/ab/cd/", "s|a|b  c|", "n"]);
  const runs = () => r.pick(["e date", "e", "s/a  b/date/e", "s|a|b  c|ge", "s/x/\\/bin\\/ls  -l/2e"]);
  for (let step = 0; step < 4_000; step++) {
    const before = many(r.int(0, 3), () => `${blanks()}${address()}${blanks()}${plain()}${r.pick([";", "\n", " ; ", "\n\n"])}`);
    const script = `${before}${blanks()}${address()}${blanks()}${r.pick(["", "!", `!${blanks()}`])}${runs()}${r.pick(["", "\n", " ", "\np"])}`;
    const reading = readRequest(request("Bash", { command: ["sed", "-n", script, "f"] as never }));
    assert.ok(reading.opaqueReasons.includes("inline-code"), JSON.stringify(script));
  }
});

test("a real path is found through missing folders and links as before", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "inf-host-path-")));
  try {
    mkdirSync(join(home, "real/deep"), { recursive: true });
    writeFileSync(join(home, "file"), "");
    for (const [target, link] of [["real", "to-real"], ["gone/away", "to-gone"], [join(home, "real/new"), "to-new"], ["to-gone/more", "to-link"], ["round", "round"], ["../outside", "up"], ["closed", "to-closed"]] as const) symlinkSync(target, join(home, link));
    mkdirSync(join(home, "closed"), { mode: 0 });
    const found: Record<string, string | undefined> = {
      "real/deep": "real/deep", "real/deep/a/b": "real/deep/a/b", "to-real/deep/a": "real/deep/a", "to-gone": "gone/away", "to-gone/a/b": "gone/away/a/b", "to-new/a": "real/new/a",
      "to-link/a": "gone/away/more/a", "file/a": "file/a", "to-real/../a": "a", "gone/../real/a": "real/a", "round": undefined, "round/a": undefined, "up/a": "../outside/a",
      [`gone/${"a/".repeat(200)}b`]: `gone/${"a/".repeat(200)}b`, [`gone/${"a/".repeat(300)}b`]: undefined, [`to-gone/${"a/".repeat(253)}b`]: undefined, [`${"a".repeat(300)}/b`]: undefined,
      "to-closed/../file": "file", [`${"real/../".repeat(600)}file`]: "file",
    };
    for (const [path, real] of Object.entries(found)) assert.equal(realHostPath(`${home}/${path}`), real === undefined ? undefined : join(home, real), path);
    assert.equal(realHostPath("real"), undefined);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
