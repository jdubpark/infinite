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

test("an owner command that shell syntax surrounds reaches the owner", () => {
  const found: Array<[InterruptClass, string[]]> = [
    ["credentials", ["{ npm login; }", "(npm login)", "! npm login", "if npm login; then :; fi", "if true; then npm login; fi", "if false; then :; elif CI=1 npm login; then :; else :; fi", "if false; then :; else npm login > out.txt; fi",
      "while npm login; do break; done", "until npm login; do break; done", "for x in 1; do npm login; done", "for x do npm login; done", "case x in (a|x) npm login;; esac", "case x in\nx) if true; then npm login; fi;; esac",
      "time ! npm login", "time CI=1 npm login", "time -p npm login", "if time -p npm login; then :; fi", "time -p { npm login; }", "coproc npm login", "coproc job { npm login; }", "f() { npm login; }; f", "function f { npm login; }; f", "if bash -c 'npm login'; then :; fi"]],
    ["credentials", ["echo $'it\\'s'\nnpm login", "echo $'\\\\'; npm login; echo 'done'", "$'npm' login", "n$'\\x70\\155' login", "npm $'\\u006cogin'", "npm $'\\U0000006cogin\\0x'", "npm $\"login\"", "$\"npm\" \"login\""]],
    ["credentials", ["echo \"$(npm login)\"", "echo `npm login`", "echo \"`echo \\\"it's\\\"\nnpm login`\"", "echo `echo \\`npm login\\``", "diff <(npm login) out.txt", "npm test > >(npm login)", "echo \"$\\\n(npm login)\"",
      "echo \"$(echo \"it's\")\"; npm login", "echo \"$(case x in x) echo \"a\";; esac; npm login)\"", "echo \"$((1 + $(npm login)))\"", "echo \"${x:-$(npm login)}\"", "x=\"$(\necho 'a\nb'\nif npm login; then :; fi)\""]],
    ["destructive-outside-workspace", ["{ rm -rf ../other; }", "echo \"$(rm -rf ../other)\"", "time cd ..; rm -rf other", "if cd build/deep; then :; fi; rm -rf ../other"]],
    ["global-or-account-settings", ["if true; then echo x >> ~/.zshrc; fi", "echo \"$(echo x >> ~/.zshrc)\""]],
  ];
  for (const [interruptClass, commands] of found) for (const command of commands) assert.equal(classOf(command), interruptClass, JSON.stringify(command));
});

const RAISED_ONLY: Record<string, string[]> = {
  "a shell body in $'...'": ["bash -c $'npm login'", "sh -c $\"npm login\"", "bash -c $'npm \\'login\\''"],
  "a substitution among the arguments": ["npm --prefix $(pwd) login", "npm --prefix $(pwd) --userconfig \"my settings\" login", "npm --prefix $(cat <(pwd)) login"],
  "a line that continues inside double quotes": ["npm \"log\\\nin\"", "bash -c \"npm \\\n login\""],
  "an escape inside backticks": ["echo `npm \\\\\n  login`", "echo \"`npm --userconfig \\\"my settings\\\" login`\"", "echo `\\$'n\\\\x70m' login`"],
};
for (const [form, commands] of Object.entries(RAISED_ONLY)) test(`${form} is raised and never goes to the light reviewer`, () => {
  for (const command of commands) assert.ok(raised(command).includes("raise:opaque"), command);
});

test("a dollar quote is raised wherever it stands, and a program named by one stays a variable command", () => {
  for (const command of ["echo $'a'", "echo $\"a\""]) assert.deepEqual([classOf(command), raised(command)], [undefined, ["raise:opaque"]], command);
  for (const command of ["$'npm' test", "$\"npm\" test"]) assert.deepEqual(readRequest(bash(command)).opaqueReasons, ["dollar-quote", "variable-command"], command);
});

test("a dollar quote keeps the backslash of an escape that bash does not know", () => {
  for (const command of ["npm $'log\\in'", "$'n\\pm' login"]) assert.deepEqual([classOf(command), raised(command)], [undefined, ["raise:opaque"]], command);
  assert.equal(readRequest(bash("echo $'\\a\\?\\\"\\'\\\\\\q\\t'")).commands[0]!.words[1], "\u0007?\"'\\\\q\t");
});

test("two dollar signs are the process ID, so the quote after them is a plain one", () => {
  for (const dollars of ["$$", "$$$$", "$\\\n$", "$\\\n\\\n$"]) assert.equal(classOf(`echo ${dollars}'\\'; npm login; echo ''`), "credentials", JSON.stringify(dollars));
  assert.deepEqual(readShell("echo $$'a\\' \\$$'it\\'s' $$$'it\\'s' $$").commands[0]!.words, ["echo", "$$a\\", "$it's", "$$it's", "$$"]);
  assert.deepEqual([raised("echo $$'a' $$\"b\""), raised("echo $$$'a'")], [[], ["raise:opaque"]]);
  assert.ok(readShell("echo $$(npm login)").opaqueReasons.includes("command-substitution"));
});

test("a run of backslashes behind a substitution is split in a time that grows with its length", { timeout: 60_000 }, () => {
  for (const end of ["", "`", "`npm login`"]) {
    const started = performance.now();
    assert.ok(readShell(`$(${"\\".repeat(256_000)}${end}`).opaqueReasons.length > 0);
    assert.ok(performance.now() - started < 3_000, `${(performance.now() - started).toFixed(0)} ms with ${JSON.stringify(end)} at the end`);
  }
});

test("the parts of a text with substitutions share the limits of the raw lines", () => {
  const many = readRequest(bash(Array.from({ length: RAW_LINE_LIMITS.readings + 1 }, (_, index) => `$(echo ${index})`).join("\n")));
  const long = readRequest(bash(`echo $(echo ${"x".repeat(RAW_LINE_LIMITS.length)})`));
  assert.equal(many.raw.length, RAW_LINE_LIMITS.readings);
  assert.equal(long.raw.length, 0);
  for (const reading of [many, long]) assert.ok(reading.opaqueReasons.includes("raw-line-limit"));
});

test("the words that are read as commands share one limit for the parts of the whole request", () => {
  const words = (count: number) => Array.from({ length: count }, (_, word) => `runner a b '${Array.from({ length: 400 }, (_, index) => `$(w${word}x${index})`).join(" ")}'`).join("\n");
  assert.deepEqual([raised(words(2)), raised(words(8))], [[], ["raise:opaque"]]);
});

test("a directory change behind a reserved word moves no later command, and is raised", () => {
  const reading = readRequest(bash("if cd build; then cat a; fi; cat b"));
  assert.deepEqual(reading.commands.map(command => [command.words.join(" "), command.cwd]),
    ["if cd build", "cd build", "then cat a", "cat a", "fi", "cat b"].map(words => [words, ROOT]));
  assert.ok(reading.opaqueReasons.includes("unresolved-directory"));
});

test("shell syntax around an ordinary command raises nothing", () => {
  for (const command of ["if [ -f a ]; then npm test; else npm run build; fi", "for file in a b; do echo one; done", "{ npm test; } > out.txt", "case x in a) npm test;; b|c) npm run lint;; esac", "f() { npm test; }; f", "! grep -q TODO src/a.ts"]) {
    assert.equal(classOf(command), undefined, command);
    assert.deepEqual(raised(command), [], command);
  }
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
    "one command that repeats rm": [256_000, index => `rm $PART/${index} `], "one removal per line": [500_000, index => `rm -rf $PART/${index}\n`],
    "one letter per line": [500_000, () => "a\n"], "words after the command of script": [500_000, index => index ? "$A " : "script -c true "],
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
  const command = `cd ${"a/".repeat(2_000)}; cd ${"b/".repeat(100)}; cat c`, reading = readRequest(bash(command));
  assert.ok(reading.opaqueReasons.includes("unresolved-directory"));
  assert.ok(raise(bash(command), { rejectHistory: false }, reading).includes("raise:opaque"));
  assert.deepEqual(reading.targets.map(target => target.path), [`${ROOT}${"/a".repeat(2_000)}`]);
  assert.equal(readRequest(bash(`${"cd a;".repeat(100)}cat b`)).targets.at(-1)!.path, `${ROOT}${"/a".repeat(100)}/b`);
});

const LOGIN = ["npm login", "npm \\\n  login", "n\"p\"m 'login'", "CI=1 npm login", "true && npm login", "$(true) npm login"];
const QUOTED = ["npm --userconfig \"my settings\" login", "$'n\\x70m' login", "$'\\U6epm\\0x' login", "\"npm\" $\"login\""];
const NOISE = ["true", "echo 'two\nlines'", "cat <<< \"it's\"", "cat <<< it\\'s", "# see <<EOF", "# don't", "echo $'it\\'s'", "echo \"$(echo \"it's\")\"", "true \\\n  && true", "echo $((1<<2))", "echo \"it's\" '\"'",
  "echo $'\\\\' $'\\'\"'", "echo $$'\\'", "echo $\\\n$'\\' $$$'\\''", "echo `echo \\`echo it\\``", "case x in x) echo \"it's\";; esac", "echo \"$(case x in (y) ;; x) echo \")\";; esac)\"", "((1<<2))", "cat <(echo \"it's\")"];
const TEXT = [...BODY, "x=$(echo \"it's\")", "cat <<EOF", "cat <<'EOF'", ")", "'\"'", "$((1<<2))", "\\", "echo \"$(cat"];
const escaped = (text: string, special: RegExp) => text.replace(special, "\\$&");
const ESCAPING: ReadonlyArray<(source: string) => string> = [
  source => `echo \`${escaped(source, /[\\`$]/g)}\n\``, source => `bash -c ${quoteWord(source)}`, source => `bash -c "${escaped(source, /[\\`$"]/g)}"`,
];
const NEST: ReadonlyArray<(source: string) => string> = [
  ...ESCAPING, ...ESCAPING, source => source, source => source, source => source, source => `echo "$(${source}\n)"`, source => `x=$(\n${source}\n)`, source => `(${source}\n)`, source => `if true; then\n${source}\nfi`,
  source => `if false; then :; else\n${source}\nfi`, source => `if\n${source}\nthen :; elif true; then :; fi`, source => `for x in 1; do ${source}\ndone`, source => `while ${source}\ndo break; done`,
  source => `until ! {\n${source}\n}; do break; done`, source => `case x in y) ;; (x) ${source}\n;; esac`, source => `f() { ${source}\n}; f`, source => `function f { ${source}\n}; f`,
  source => `time { ${source}\n}`, source => `coproc { ${source}\n}; wait`, source => `cat <(${source}\n)`, source => `echo "$(echo "it's $(${source}\n)")"`, source => `cat <<EOT\nit's "$(${source}\n)\nEOT`,
];

function shellSource(r: Rand) {
  const place = r.pick(["after", "after", "before", "in a body that runs", "in an expansion", "on the operator's line"]), plain = r.chance(0.3);
  const login = r.pick(r.chance(0.3) ? QUOTED : LOGIN), nests = [r.pick(NEST), r.pick(NEST)], escapes = nests.some(nest => ESCAPING.includes(nest));
  const noise = () => r.chance(0.5) ? `${r.pick(NOISE)}\n` : "";
  const nested = (source: string) => `${noise()}${nests.reduce((inner, nest) => nest(inner), source)}`;
  if (r.chance(0.3)) return { source: nested(`${noise()}${login}\n${noise()}`), raisedOnly: escapes && /["'\\]/.test(login) };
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
  return plain ? { source, raisedOnly: false } : { source: nested(source), raisedOnly: escapes && QUOTED.includes(login) };
}

test("a command that a real bash runs reaches the owner, or the strong reviewer when a nested quote hides it", { timeout: 120_000 }, t => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "raw-lines-"))), log = join(folder, "log");
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  for (const name of ["bash", "cat"]) symlinkSync(realpathSync(`/bin/${name}`), join(folder, name));
  writeFileSync(join(folder, "npm"), `#!/bin/bash\necho "$*" >> '${log}'\n`);
  chmodSync(join(folder, "npm"), 0o755);
  const seed = Number(process.env.RAW_LINES_SEED ?? 721), r = rand(seed), missed: string[] = [];
  let ran = 0, hidden = 0, onlyRaised = 0;
  for (let step = 0; step < 800; step++) {
    const { source, raisedOnly } = shellSource(r);
    rmSync(log, { force: true });
    spawnSync("bash", ["-c", source], { cwd: folder, env: { PATH: folder, HOME: folder }, stdio: "ignore", timeout: 10_000 });
    if (!existsSync(log)) continue;
    ran++;
    const request = bash(source), reading = readRequest(request);
    if (!classify(request, CLASSES, {}, { ...reading, raw: [] })) hidden++;
    if (classify(request, CLASSES, {}, reading)) continue;
    const reasons = raise(request, { rejectHistory: false }, reading);
    if (raisedOnly && reasons.length) onlyRaised++;
    else missed.push(`seed=${seed} step=${step} raised=${reasons} ${JSON.stringify(source)}`);
  }
  t.diagnostic(`seed=${seed}: bash ran the command in ${ran} of 800 sources, the ordinary reading hid it in ${hidden}, and ${onlyRaised} were only raised`);
  assert.deepEqual(missed, []);
  assert.ok(ran > 400 && hidden > 100 && onlyRaised < ran / 8, `${ran} ran, ${hidden} hidden, ${onlyRaised} only raised`);
});
