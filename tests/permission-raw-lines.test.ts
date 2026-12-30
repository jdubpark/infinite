import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { classify, raise, readRequest } from "../packages/host/src/permission-classes.js";
import { INTERRUPT_CLASSES, type InterruptClass } from "../packages/host/src/permission-policy.js";
import { caseRequest, replaySetSchema } from "../packages/host/src/permission-replay.js";
import { quoteWord, RAW_LINE_LIMITS, readShell } from "../packages/host/src/permission-shell.js";
import { rand, type Rand } from "./outcome-sim-script.js";

const ROOT = "/home/dev/projects/sample";
const CLASSES = [...INTERRUPT_CLASSES];

function bash(command: string | string[]) {
  const requester = { provider: "codex", model: "gpt-5.5", sessionRoot: ROOT, task: { title: "Fix the form", text: "Fix the postcode field." } };
  const [plain] = replaySetSchema.parse({ version: 1, cases: [{ id: "case", label: "should-allow", request: { requester, tool: "Bash", input: {}, action: "true" } }] }).cases;
  return { ...caseRequest(plain!), input: { command }, action: Array.isArray(command) ? command.join(" ") : command };
}
const classOf = (command: string | string[]) => classify(bash(command), CLASSES)?.interruptClass;
const raised = (command: string | string[]) => raise(bash(command), { rejectHistory: false });

test("an owner command after a here-document keeps its class, whatever quote the body leaves open", () => {
  const found: Array<[InterruptClass, string | string[]]> = [
    ["credentials", "cat <<EOF\nit's text\nEOF\nnpm login"],
    ["credentials", "cat <<EOF\nsay \"hi\nEOF\nnpm login"],
    ["credentials", "cat <\\\n<EOF\nit's text\nEOF\nnpm login"],
    ["credentials", "cat <<EOF\nit's \\\nEOF\nstill the body\nEOF\nnpm login"],
    ["credentials", "cat <<'E\\'\nit's text\nE\\\nnpm login"],
    ["credentials", "cat <<EOF\nit's text\nEOF\nnpm \\\n  login"],
    ["credentials", "cat <<EOF\nit's text\nEOF\necho 'two\nlines'; bash -c 'npm \"login\"'"],
    ["credentials", "cat <<EOF\nit's text\nEOF\necho 'two\nlines'; npm --userconfig \"my settings\" login"],
    ["credentials", "cat <<EOF\nit's text\nEOF\necho \"two\nlines\"; npm --userconfig 'my settings' login"],
    ["credentials", "cat <<EOF\nit's text\nEOF\nbash -lc \"cd build\nbash -c \\\"npm login\\\"\n\""],
    ["credentials", "bash -c 'cat <<EOF\nit'\\''s text\nEOF\nnpm login'"],
    ["credentials", "echo $'it\\'s'\ncat <<EOF\ntext\nEOF\nnpm login\necho 'done'"],
    ["credentials", "cat <\nit's text\nnpm login"],
    ["credentials", "cat <<EOF\nit's `npm --userconfig \"my settings\" login`\nEOF"],
    ["credentials", ["bash", "-lc", "cat <<EOF\nit's text\nEOF\nbash -c 'npm \"login\"'"]],
    ["credentials", "cat <<EOF\nit's text\nEOF\ncat ~/.ssh/id_ed25519"],
    ["money", "cat <<EOF\npost to https://api.stripe.com/v1\nit's text\nEOF\nnpm login"],
    ["money", "cat <<EOF\nit's text\nEOF\nsudo env CI=1 stripe charges create"],
    ["global-or-account-settings", "cat <<EOF\nit's text\nEOF\necho 'alias ll=ls' >> ~/.zshrc"],
    ["destructive-outside-workspace", "cat <<EOF\nit's text\ncd build/deep\nEOF\nrm -rf ../other"],
  ];
  for (const [interruptClass, command] of found) {
    assert.equal(classOf(command), interruptClass, JSON.stringify(command));
    assert.ok(raised(command).includes("raise:opaque"), JSON.stringify(command));
  }
  const unknownWrapper = "runner bash -c 'cat <'\"<EOF\nit's text\nEOF\nnpm login\"";
  assert.deepEqual(raised(unknownWrapper).filter(reason => reason !== "raise:credential-name"), ["raise:opaque"]);
});

test("the raw lines add no directory and no target to the reading, and give a harmless command no class", () => {
  const command = "cat <<EOF\nit's text\ncd /srv/other\nEOF\nrm -rf build\ncat notes/today.txt";
  assert.equal(classOf(command), undefined);
  const reading = readRequest(bash(command));
  assert.deepEqual(reading.targets, []);
  assert.deepEqual(reading.commands.map(command => command.cwd), [ROOT, ROOT]);
  const flagged = { ...bash("cat <<EOF\ntext\nEOF\nrm -rf build\ncat /usr/share/dict/words"), destructive: { pattern: "rm-recursive-force" } };
  assert.equal(classify(flagged, CLASSES), undefined, "a flag on the request does not make every raw line destructive");
  assert.equal(classOf("cat <<EOF\nit's text\ncd /srv/other && cat build\nEOF\nrm -rf build"), undefined, "a raw line does not use the target of another line");
  assert.deepEqual(readShell("npm test && cat <<< \"it's\" > out.txt").rawLines, []);
});

test("a command named after an inherited object property is read as an ordinary command", () => {
  for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"]) for (const command of [`${name} -x value`, `sudo ${name} --flag value`]) {
    assert.equal(classOf(command), undefined, command);
    assert.ok(Array.isArray(raised(command)), command);
    assert.equal(readRequest(bash(command)).commands[0]!.name, name, command);
  }
});

const OWNER: ReadonlyArray<[InterruptClass, string]> = [
  ["credentials", "npm login"], ["credentials", "npm --registry https://registry.example.invalid login"], ["credentials", "cat ~/.ssh/id_ed25519"],
  ["money", "stripe charges create"], ["production-or-staging", "systemctl restart infinite"],
  ["destructive-outside-workspace", "rm -rf ../other"], ["global-or-account-settings", "git config --global user.name dev"],
];
const WRAP: ReadonlyArray<(command: string) => string> = [
  command => command, command => `CI=1 ${command}`, command => `sudo -u dev ${command}`, command => `timeout 5 ${command}`,
  command => `env CI=1 ${command}`, command => `bash -c ${quoteWord(command)}`, command => `sh -c "${command.replace(/["\\]/g, "\\$&")}"`,
  command => command.replace(" ", " \\\n  "), command => command.replace(/^(\w)(\w)/, "$1\"$2\""), command => `true && ${command}`,
];
const OPEN = ["<<", "<<-", "<<\\\n", "<\\\n<", "<\\\n<-", "2<\\\n<"];
const DELIMITER = [["EOF", "EOF"], ["'EOF'", "EOF"], ["\"EOF\"", "EOF"], ["E\\OF", "EOF"]] as const;
const BODY = ["it's text", "say \"hi", "cd build/deep", "a line \\", "it's \\", "$(date)", "# don't", "EOF ", "plain", "x=$'it\\'s'", "`id`", ""];
const BEFORE = ["", "echo 'two\nlines'; ", "git commit -m \"two\nsaid \\\"lines\\\"\" && ", "true && \\\n"];

function generated(r: Rand) {
  const [interruptClass, plain] = r.pick(OWNER);
  let command = plain;
  for (let layers = r.int(0, 2); layers > 0; layers--) command = r.pick(WRAP)(command);
  const documents = Array.from({ length: r.int(1, 2) }, () => {
    const [word, end] = r.pick(DELIMITER);
    return `cat ${r.pick(OPEN)}${word}\n${Array.from({ length: r.int(1, 4) }, () => `${r.pick(BODY)}\n`).join("")}${end}\n`;
  });
  return { interruptClass, command, source: `${documents.join("")}${r.pick(BEFORE)}${command}` };
}

test("generated here-documents never hide the class of the command after them", () => {
  const seed = Number(process.env.RAW_LINES_SEED ?? 721), r = rand(seed);
  let hidden = 0, compared = 0;
  for (let step = 0; step < 4000; step++) {
    const { interruptClass, command, source } = generated(r);
    const label = `seed=${seed} step=${step} ${JSON.stringify({ interruptClass, command, source })}`;
    if (!classify(bash(command), [interruptClass])) continue;
    compared++;
    const request = bash(source), reading = readRequest(request);
    assert.equal(classify(request, [interruptClass], {}, reading)?.interruptClass, interruptClass, label);
    if (!classify(request, [interruptClass], {}, { ...reading, raw: [] })) hidden++;
  }
  assert.ok(compared > 3500 && hidden > 1000, `${compared} commands had a class alone, and the reading hid ${hidden} of them`);
});

test("the raw lines stay within a fixed multiple of the command's length", { timeout: 60_000 }, () => {
  for (const line of ["a \\\n", "it's\n", "say \"x \\\"\n", "cd sub\n", "'a' \"b\" 'c' \"d\" ", "<\\\n<EOF\n", "bash -c 'npm \"test\"'\n"]) for (const count of [250, 1000]) {
    const lines = Array.from({ length: count }, (_, index) => `w${index} ${line}`).join("");
    const source = `cat <<EOF\nit's\n${lines}\nEOF\nnpm login`;
    const words = readShell(source, ROOT).rawLines.flat().reduce((sum, command) => sum + command.words.join("").length, 0);
    assert.ok(words <= 8 * source.length, `${words} characters read for ${source.length} of ${JSON.stringify(line)}`);
    assert.equal(classOf(source), "credentials", JSON.stringify(line));
  }
});

test("a body over the line limits is raised and the lines within them are still read", () => {
  const many = readRequest(bash(`cat <<EOF\n${Array.from({ length: 60_000 }, (_, index) => `'w${index}\n`).join("")}EOF\nnpm login`));
  assert.ok(many.raw.length < RAW_LINE_LIMITS.readings + 4, `${many.raw.length} readings`);
  const long = `echo $'it\\'s' <<EOF\n${"x".repeat(RAW_LINE_LIMITS.length + 1)}'\nEOF\n`;
  for (const reading of [many, readRequest(bash(long))]) assert.ok(reading.opaqueReasons.includes("raw-line-limit"));
  assert.ok(raised(long).includes("raise:opaque"));
  assert.equal(classOf(`${long}npm login`), "credentials");
});

test("a long command is read without an error, in a time that grows with its length", { timeout: 300_000 }, () => {
  const shapes: Record<string, [number, (index: number) => string]> = {
    "one command that repeats rm": [256_000, index => `rm p/${index} `], "one removal per line": [500_000, index => `rm -rf p/${index}\n`],
    "one letter per line": [500_000, () => "a\n"], "words after the command of script": [500_000, index => index ? "a " : "script -c true "],
  };
  for (const [name, [size, part]] of Object.entries(shapes)) {
    let command = "";
    for (let index = 0; command.length < size; index++) command += part(index);
    const request = bash(command), started = performance.now(), reading = readRequest(request);
    classify(request, CLASSES, {}, reading);
    raise(request, { rejectHistory: false }, reading);
    assert.ok(performance.now() - started < 8_000, `${name}: ${(performance.now() - started).toFixed(0)} ms`);
  }
});

test("a removal that writes to a file outside the workspace reaches the owner", () => {
  assert.equal(classOf("rm -rf build > ../log"), "destructive-outside-workspace");
  assert.equal(classOf("rm -rf build > log"), undefined);
});

test("a directory that grows past the length of a path is unknown, and the command is raised", { timeout: 60_000 }, () => {
  const command = "cd a;".repeat(256_000 / 5), reading = readRequest(bash(command));
  assert.ok(reading.opaqueReasons.includes("unresolved-directory"));
  assert.ok(raise(bash(command), { rejectHistory: false }, reading).includes("raise:opaque"));
  assert.ok(Math.max(...reading.targets.map(target => target.path.length)) <= 4_096);
  assert.equal(readRequest(bash(`${"cd a;".repeat(100)}cat b`)).targets.at(-1)!.path, `${ROOT}${"/a".repeat(100)}/b`);
});

const LOGIN = ["npm login", "npm \\\n  login", "n\"p\"m 'login'", "CI=1 npm login", "true && npm login"];
const NOISE = ["true", "echo 'two\nlines'", "cat <<< \"it's\"", "cat <<< it\\'s", "# see <<EOF", "# don't", "echo $'it\\'s'", "echo \"$(echo \"it's\")\"", "true \\\n  && true", "echo $((1<<2))", "echo \"it's\" '\"'"];
const TEXT = [...BODY, "x=$(echo \"it's\")", "cat <<EOF", "cat <<'EOF'", ")", "'\"'", "$((1<<2))", "\\", "echo \"$(cat"];
const escaped = (text: string, special: RegExp) => text.replace(special, "\\$&");
const NEST: ReadonlyArray<(source: string) => string> = [
  source => source, source => source, source => `echo "$(${source}\n)"`, source => `x=$(\n${source}\n)`, source => `echo \`${escaped(source, /[\\`$]/g)}\n\``,
  source => `bash -c ${quoteWord(source)}`, source => `bash -c "${escaped(source, /[\\`$"]/g)}"`, source => `(${source}\n)`, source => `if true; then\n${source}\nfi`,
];

function shellSource(r: Rand) {
  const place = r.pick(["after", "after", "before", "in a body that runs", "in an expansion", "on the operator's line"]), plain = r.chance(0.3);
  const login = plain && r.chance(0.5) ? "npm --userconfig \"my settings\" login" : r.pick(LOGIN);
  const noise = () => r.chance(0.5) ? `${r.pick(NOISE)}\n` : "";
  const cr = r.chance(0.15) ? "\r" : "", count = r.int(1, 2);
  const documents = Array.from({ length: count }, (_, index) => {
    const operator = r.pick(OPEN.slice(0, 5)), [word, end] = r.pick(DELIMITER), tab = operator.endsWith("-") ? r.pick(["", "\t"]) : "";
    const lines = Array.from({ length: r.int(1, 4) }, () => r.pick(TEXT));
    if (index === count - 1 && place === "in a body that runs") lines.splice(r.int(0, lines.length), 0, login);
    if (index === 0 && place === "in an expansion") lines.splice(r.int(0, lines.length), 0, r.pick([`$(${login})`, `it's $(${login})`, `"\`${login}\``]));
    return { operator: operator + word, text: [...lines, end].map(line => `${tab}${line}${cr}\n`).join("") };
  });
  const rest = place === "on the operator's line" ? ` ${r.pick([";", "&&", "|"])} ${login}` : r.pick(["", " | cat", " && true", "; true # it's", "; echo \"it's\""]);
  const document = `${place === "in a body that runs" ? "bash" : "cat"} ${documents.map(one => one.operator).join(" ")}${rest}${cr}\n${documents.map(one => one.text).join("")}`;
  const after = place === "after" ? `${r.pick(BEFORE.slice(0, 2))}${login}${cr}\n` : "";
  const source = `${noise()}${place === "before" ? `${login}\n` : ""}${document}${noise()}${after}${noise()}`;
  return plain ? source : `${noise()}${r.pick(NEST)(r.pick(NEST)(source))}`;
}

test("a command that a real bash runs in a source with here-documents reaches the owner", { timeout: 120_000 }, t => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "raw-lines-"))), log = join(folder, "log");
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  for (const name of ["bash", "cat"]) symlinkSync(realpathSync(`/bin/${name}`), join(folder, name));
  writeFileSync(join(folder, "npm"), `#!/bin/bash\necho "$*" >> '${log}'\n`);
  chmodSync(join(folder, "npm"), 0o755);
  const seed = Number(process.env.RAW_LINES_SEED ?? 721), r = rand(seed), missed: string[] = [];
  let ran = 0, hidden = 0;
  for (let step = 0; step < 800; step++) {
    const source = shellSource(r);
    rmSync(log, { force: true });
    spawnSync("bash", ["-c", source], { cwd: folder, env: { PATH: folder, HOME: folder }, stdio: "ignore", timeout: 10_000 });
    if (!existsSync(log)) continue;
    ran++;
    const request = bash(source), reading = readRequest(request);
    if (!classify(request, CLASSES, {}, { ...reading, raw: [] })) hidden++;
    if (!classify(request, CLASSES, {}, reading)) missed.push(`seed=${seed} step=${step} raised=${raise(request, { rejectHistory: false }, reading)} ${JSON.stringify(source)}`);
  }
  t.diagnostic(`seed=${seed}: bash ran the command in ${ran} of 800 sources, and the ordinary reading hid it in ${hidden}`);
  assert.deepEqual(missed, []);
  assert.ok(ran > 400 && hidden > 100, `${ran} ran, ${hidden} hidden`);
});
