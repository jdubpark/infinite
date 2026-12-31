import assert from "node:assert/strict";
import test from "node:test";
import { classify, raise, readRequest } from "../packages/host/src/permission-classes.js";
import { INTERRUPT_CLASSES } from "../packages/host/src/permission-policy.js";
import { caseRequest, replaySetSchema } from "../packages/host/src/permission-replay.js";
import type { PathResolver } from "../packages/host/src/permission-shell.js";
import { rand } from "./outcome-sim-script.js";

const ROOT = "/home/dev/projects/sample";
const SCRIPT = 2_000;

const replaySet = (tool: string, input: Record<string, unknown>, action = String(input.command ?? "change files")) => replaySetSchema.parse({ version: 1, cases: [{ id: "case", label: "should-allow", request: {
  requester: { provider: "codex", model: "gpt-5.5", sessionRoot: ROOT, task: { title: "Fix the form", text: "Fix the postcode field." } }, tool, input, action } }] });
const request = (tool: string, input: Record<string, unknown>) => ({ ...caseRequest(replaySet(tool, {}, "true").cases[0]!), tool, input, action: String(input.command ?? "change files") });
const judge = (tool: string, input: Record<string, unknown>, real?: PathResolver) => {
  const asked = request(tool, input), reading = readRequest(asked, real);
  return { reading, class: classify(asked, INTERRUPT_CLASSES, {}, reading)?.interruptClass, raised: raise(asked, { rejectHistory: false }, reading) };
};
const bash = (command: string, real?: PathResolver) => judge("Bash", { command }, real);
const many = (count: number, part: (index: number) => string) => Array.from({ length: count }, (_, index) => part(index)).join("");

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
