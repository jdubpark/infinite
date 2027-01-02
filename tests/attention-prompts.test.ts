import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { blockDestructive } from "../packages/attention/src/attention.js";
import { detectPrompt, isIdleScreen } from "../packages/attention/src/prompts.js";
import { roleForLabel } from "../packages/attention/src/roles.js";

const screen = (name: string) =>
  readFileSync(new URL(`./fixtures/screens/${name}.txt`, import.meta.url), "utf8").split("\n");

test("roles follow the label text", () => {
  assert.equal(roleForLabel("Yes"), "accept");
  assert.equal(roleForLabel("Yes, proceed"), "accept");
  assert.equal(roleForLabel("Yes, and don't ask again for rm commands"), "accept-always");
  assert.equal(roleForLabel("Yes, and switch to auto mode"), "accept-always");
  assert.equal(roleForLabel("No, and tell Claude what to do differently (esc)"), "reject-with-feedback");
  assert.equal(roleForLabel("No, continue without running it"), "reject");
  assert.equal(roleForLabel("Chat about this"), "other");
});

test("claude permission dialog inside a box", () => {
  const p = detectPrompt(screen("claude-permission"), "claude");
  assert.ok(p);
  assert.equal(p.kind, "permission");
  assert.equal(p.title, "Do you want to proceed?");
  assert.match(p.detail ?? "", /rm -rf build/);
  assert.equal(p.options.length, 3);
  assert.equal(p.options[1].label, "Yes, and don't ask again for rm commands in /home/dev/projects/infinite");
  assert.equal(p.highlighted, 0);
  assert.equal(p.acceptsText, true);
  assert.equal(p.multiSelect, false);
});

test("Claude Code Mode confirmation is an owner-reserved prompt", () => {
  const captured = screen("claude-code-mode");
  const prompt = detectPrompt(captured, "claude");
  assert.ok(prompt);
  assert.equal(prompt.kind, "permission");
  assert.equal(prompt.title, "Code Mode (experimental)");
  assert.match(prompt.detail ?? "", /In Code Mode, Claude works by writing and running JavaScript/);
  assert.deepEqual(prompt.options, [
    { index: 0, label: "No, start without it", role: "reject" },
    { index: 1, label: "Yes, turn on Code Mode", role: "accept" },
  ]);
  assert.equal(prompt.highlighted, 0);
  assert.equal(prompt.acceptsText, false);
  assert.equal(prompt.multiSelect, false);
  assert.equal(prompt.pinned, true);

  const yesSelected = captured.map(line => line.replace("❯ No, start without it", "No, start without it")
    .replace("Yes, turn on Code Mode", "❯ Yes, turn on Code Mode"));
  assert.equal(detectPrompt(yesSelected, "claude")?.highlighted, 1);
  assert.equal(detectPrompt(["Claude Code is ready."], "claude"), null);
  assert.equal(detectPrompt(["The transcript mentions Code Mode (experimental)."], "claude"), null);
  assert.equal(detectPrompt(["Code Mode (experimental)", "No, start without it", "Yes, turn on Code Mode"], "claude"), null);

  const wrapped = captured.flatMap(line => line.trim() === "❯ No, start without it" ? ["      ❯ No, start without", "        it"]
    : line.trim() === "Yes, turn on Code Mode" ? ["      Yes, turn on", "        Code Mode"] : [line]);
  const wrappedPrompt = detectPrompt(wrapped, "claude");
  assert.deepEqual(wrappedPrompt?.options.map(option => option.label), ["No, start without it", "Yes, turn on Code Mode"]);

  const trust = detectPrompt(screen("claude-trust"), "claude");
  assert.ok(trust);
  assert.match(trust.title, /^Quick safety check: Is this a project you created or one you trust\?/);
  assert.equal(trust.kind, "permission");
  assert.equal(trust.options[0].label, "No, exit");
  assert.equal(trust.pinned, true);
});

const staleCodeModeMenu = (highlighted: "no" | "yes") => [
  "Code Mode (experimental)",
  `${highlighted === "no" ? "❯ " : "  "}No, start without it`,
  `${highlighted === "yes" ? "❯ " : "  "}Yes, turn on Code Mode`,
];

test("Code Mode selects the final dialog when an older No menu remains above it", () => {
  const live = screen("claude-code-mode").map(line => line.replace("❯ No, start without it", "No, start without it")
    .replace("Yes, turn on Code Mode", "❯ Yes, turn on Code Mode"));
  const lines = [...staleCodeModeMenu("no"), "", ...live];
  const prompt = detectPrompt(lines, "claude");
  assert.equal(prompt?.title, "Code Mode (experimental)");
  assert.equal(prompt?.highlighted, 1);
  assert.equal(prompt?.pinned, true);
  assert.ok(prompt && prompt.blockStart >= staleCodeModeMenu("no").length + 1);
});

test("Code Mode selects the final dialog when an older Yes menu remains above it", () => {
  const lines = [...staleCodeModeMenu("yes"), "", ...screen("claude-code-mode")];
  const prompt = detectPrompt(lines, "claude");
  assert.equal(prompt?.title, "Code Mode (experimental)");
  assert.equal(prompt?.highlighted, 0);
  assert.equal(prompt?.pinned, true);
  assert.ok(prompt && prompt.blockStart >= staleCodeModeMenu("yes").length + 1);
});

test("an old Code Mode menu above a yes-no prompt leaves the yes-no prompt open", () => {
  const prompt = detectPrompt([...staleCodeModeMenu("no"), "Continue? [y/N]"], "claude");
  assert.equal(prompt?.kind, "yes-no");
  assert.equal(prompt?.title, "Continue? [y/N]");
});

test("another prompt's key hint is not the Code Mode footer", () => {
  for (const cursor of ["no", "yes"] as const) {
    const prompt = detectPrompt([...staleCodeModeMenu(cursor), "", "Press y to proceed or n to cancel [Y/n]"], "claude");
    assert.equal(prompt?.kind, "yes-no", cursor);
    assert.equal(prompt?.title, "Press y to proceed or n to cancel [Y/n]", cursor);
  }
  for (const hint of ["Press Enter to continue", "Esc to cancel", "Enter to confirm"])
    assert.notEqual(detectPrompt([...staleCodeModeMenu("no"), hint], "claude")?.title, "Code Mode (experimental)", hint);
});

test("characters after an old Code Mode menu that are not its footer leave no open dialog", () => {
  for (const trailing of ["❯", ">", "›", "$", "!!!", "继续", "/"]) {
    for (const cursor of ["no", "yes"] as const)
      assert.notEqual(detectPrompt([...staleCodeModeMenu(cursor), "", trailing], "claude")?.title, "Code Mode (experimental)", `${cursor} menu, then ${trailing}`);
    assert.notEqual(detectPrompt([...screen("claude-code-mode"), trailing], "claude")?.title, "Code Mode (experimental)", `footer, then ${trailing}`);
  }
  const idle = [...staleCodeModeMenu("no"), "", "❯"];
  assert.equal(isIdleScreen(idle, "claude"), true);
  assert.equal(detectPrompt(idle, "claude"), null);
  assert.equal(detectPrompt([...staleCodeModeMenu("no"), "Task continued in the transcript."], "claude"), null);
});

test("the Code Mode footer is read at every wrap width", () => {
  const footer = ["Tell us how it goes with /feedback", "Enter to confirm · Esc to start without it"];
  for (let width = 1; width <= 80; width++) {
    const lines = screen("claude-code-mode").flatMap(line =>
      footer.includes(line.trim()) ? line.trim().match(new RegExp(`.{1,${width}}`, "g")) ?? [] : [line]);
    assert.equal(detectPrompt(lines, "claude")?.title, "Code Mode (experimental)", `width ${width}`);
  }
});

test("Code Mode option fragments cannot combine across unrelated screen text", () => {
  assert.equal(detectPrompt([
    "Code Mode (experimental)",
    "❯ Yes, turn on Code Mode",
    "The transcript continues here.",
    "No, start without it",
  ], "claude"), null);
});

test("Code Mode takes precedence over an older numbered permission menu", () => {
  const lines = [...screen("claude-permission"), "", ...screen("claude-code-mode")];
  const prompt = detectPrompt(lines, "claude");
  assert.equal(prompt?.title, "Code Mode (experimental)");
  assert.ok(prompt && prompt.blockStart >= screen("claude-permission").length + 1);
});

test("Code Mode takes precedence over an older folder-trust menu", () => {
  const lines = [...screen("claude-trust"), "", ...screen("claude-code-mode")];
  const prompt = detectPrompt(lines, "claude");
  assert.equal(prompt?.title, "Code Mode (experimental)");
  assert.ok(prompt && prompt.blockStart >= screen("claude-trust").length + 1);
});

test("transcript lines above a boxed dialog are not part of its header", () => {
  const lines = ["⏺ I'll remove the stale build directory first.", "  Then rebuild from scratch.", ...screen("claude-permission")];
  const p = detectPrompt(lines, "claude");
  assert.ok(p);
  assert.equal(p.title, "Do you want to proceed?");
  assert.equal(p.detail, "Bash command\nrm -rf build\nRemove the stale build directory");
  assert.doesNotMatch(p.detail ?? "", /stale build directory first|rebuild/);
  assert.equal(p.fingerprint, detectPrompt(screen("claude-permission"), "claude")!.fingerprint);
});

test("codex command approval", () => {
  const p = detectPrompt(screen("codex-command"), "codex");
  assert.ok(p);
  assert.equal(p.kind, "permission");
  assert.equal(p.title, "Would you like to run the following command?");
  assert.match(p.detail ?? "", /npm test/);
  assert.equal(p.options.length, 4);
  assert.equal(p.options[3].role, "reject-with-feedback");
  assert.equal(p.highlighted, 0);
});

test("the lowest numbered block wins when two exist", () => {
  const lines = [...screen("demo-dialog"), "", "Options", "  1. Alpha", "❯ 2. Beta"];
  const p = detectPrompt(lines, "demo");
  assert.ok(p);
  assert.equal(p.options.map((o) => o.label).join("|"), "Alpha|Beta");
  assert.equal(p.highlighted, 1);
  assert.equal(p.kind, "menu");
});

test("yes/no line", () => {
  const p = detectPrompt(screen("yesno"), "grok");
  assert.ok(p);
  assert.equal(p.kind, "yes-no");
  assert.equal(p.title, "Continue? [y/N]");
  assert.deepEqual(p.options.map((o) => o.label), ["Yes", "No"]);
  assert.equal(p.acceptsText, true);
  assert.equal(p.detail, "Installing 3 packages");
});

const question = "Continue? [Y/n]";
const yesNo = (...above: string[]) => detectPrompt([...above, question], "claude")!;

test("two yes-or-no questions with one last line differ by the lines directly above them", () => {
  const install = yesNo("Install dependencies"), overwrite = yesNo("Overwrite configuration");
  assert.deepEqual([install.title, install.detail, overwrite.detail], [question, "Install dependencies", "Overwrite configuration"]);
  assert.notEqual(install.fingerprint, overwrite.fingerprint);
});

for (const [kind, ...rows] of [
  ["a command with a pipe", "git reset --hard | cat"],
  ["a list", "These packages will be removed:", "- package-a", "- package-b"],
  ["a command on two lines", "git reset --hard \\", "| cat"],
  ["a command that reads its input", "tar xf -"],
  ["a shell function", "cleanup() { git reset --hard; }"],
]) test(`${kind} above a yes-or-no question belongs to it`, () => {
  const found = yesNo("Install dependencies", ...rows);
  assert.equal(found.detail, ["Install dependencies", ...rows].join("\n"));
  assert.deepEqual(blockDestructive(found), rows.some(row => row.includes("git reset --hard")) ? { pattern: "git-reset-hard" } : undefined);
});

test("the recorded question of apt shows what it installs, and no line above that", () => {
  const recorded = screen("apt-install"), rows = recorded.slice(0, 12).map(row => row.trim());
  const apt = detectPrompt(recorded, "demo")!;
  assert.deepEqual([apt.title, apt.detail], ["Do you want to continue? [Y/n]", rows.join("\n")]);
  assert.equal(detectPrompt(["$ apt-get install fortune-mod", ...recorded], "demo")!.fingerprint, apt.fingerprint);
});

test("the recorded question of openssl stands alone, because a row with a clock time is directly above it", () => {
  const signing = detectPrompt(screen("openssl-ca"), "demo")!;
  assert.deepEqual([signing.kind, signing.title, signing.detail], ["yes-no", "Sign the certificate? [y/n]:", undefined]);
});

for (const [name, title] of [["npx-install", "Ok to proceed? (y)"], ["pip-uninstall", "Proceed (Y/n)?"]] as const)
  test(`the recorded question of ${name} is a yes-or-no question with every row above it`, () => {
    const recorded = screen(name), found = detectPrompt(recorded, "demo"), rows = recorded.map(row => row.trim()).filter(Boolean);
    assert.deepEqual([found?.kind, found?.title, found?.detail], ["yes-no", title, rows.slice(0, -1).join("\n")]);
  });

test("a row that only mentions (y), (Y/n) or (yes/no), or that wants a whole word, is no yes-or-no question", () => {
  for (const row of ["Use option (y)", "Is this OK? (yes)", "Answer with (Y/n) here.", "Did you mean yarn? (y) or (n)", "Proceed (Y/n)? y", "Ok to proceed? (y) n", "Are you sure you want to continue connecting (yes/no)?"])
    assert.equal(detectPrompt(["Install dependencies", row], "demo"), null, row);
  const menu = ["Would you like to run the following command?", "  $ npm run check", "› 1. Yes, proceed (y)", "  2. No, and tell Codex what to do differently (esc)"];
  assert.equal(detectPrompt(menu, "codex")?.kind, "permission");
  assert.equal(detectPrompt([...menu.slice(0, 3), "  2. Stop this command? (y)"], "codex")?.kind, "permission");
});

for (const [border, ...rows] of [
  ["a blank row", ""],
  ["a frame", "──────────", "╭─ Setup ─╮"],
  ["a key hint", "Esc to cancel"],
  ["a spinner", "⠙ Resolving packages", "✻ Resolving packages", "Installing build dependencies ... \\", "Solving environment: |"],
  ["a timer", "Resolving packages (12s)", "Elapsed 0:42", "Elapsed 0:43"],
  ["a percentage", "Resolving packages 40%", "Resolving packages 41%"],
  ["a counter", "Resolving 3 of 10", "Resolving 4 of 10", "Resolving [4/10]"],
]) test(`${border} above a yes-or-no question ends the lines that belong to it`, () => {
  for (const row of rows) {
    assert.deepEqual([yesNo("Install dependencies", row).fingerprint, yesNo("Install dependencies", row).detail], [yesNo().fingerprint, undefined], row);
    assert.equal(yesNo(row, "Install dependencies").detail, "Install dependencies", row);
  }
});

test("a question directly below a menu holds the menu and its question, and one below other text or a blank row does not", () => {
  const below = (title: string, marked: number) => detectPrompt(["$ make", "╭─ Setup ─╮", "", title, "", ...["Yes", "No"].map((label, i) => `${i === marked ? "›" : " "} ${i + 1}. ${label}`),
    "     Press y to proceed or n to cancel [Y/n]"], "claude")!;
  const log = below("Overwrite build.log?", 1);
  assert.deepEqual([log.kind, log.detail], ["yes-no", "Overwrite build.log?\n1. Yes\n2. No"]);
  assert.notEqual(below("Overwrite production.conf?", 1).fingerprint, log.fingerprint);
  assert.equal(below("Overwrite build.log?", 0).fingerprint, log.fingerprint);
  for (const option of ["❯ 1. Yes", "  2. No"]) {
    assert.equal(yesNo("Install dependencies", option, "").fingerprint, yesNo().fingerprint);
    assert.equal(yesNo(option, "Install dependencies").detail, "Install dependencies");
  }
});

test("a yes-or-no question in the last row wins over a dialog that is still shown above it", () => {
  const codex = ["  Would you like to run the following command?", "", "  $ npm run check", "", "› 1. Yes, proceed (y)", "  2. No, and tell Codex what to do differently (esc)", "", "  Press enter to confirm or esc to cancel"];
  for (const [provider, above] of [["claude", screen("claude-permission")], ["claude", screen("claude-trust")], ["codex", codex]] as const) {
    assert.equal(detectPrompt([...above], provider)?.kind, "permission");
    const prompt = detectPrompt([...above, "", "Overwrite the lockfile? [Y/n]"], provider);
    assert.deepEqual([prompt?.kind, prompt?.title], ["yes-no", "Overwrite the lockfile? [Y/n]"]);
  }
});

test("a question that starts like a key hint is a question below a menu, and the menu above it is not pinned", () => {
  const menu = ["Permission needed", "  1. No", "› 2. Yes, proceed once"], question = "     Press y to proceed or n to cancel [Y/n]";
  const prompt = detectPrompt([...menu, question], "claude");
  assert.deepEqual([prompt?.kind, prompt?.title], ["yes-no", question.trim()]);
  const above = detectPrompt([...menu, question, "", "Esc to cancel"], "claude");
  assert.deepEqual([above?.kind, above?.pinned], ["permission", false]);
});

test("a menu whose text ends with [y/n] is never a yes-or-no question, also while its last rows are missing", () => {
  const footer = ["", "Enter to confirm · Esc to cancel"];
  for (const [first, rows] of [
    [1, ["Overwrite the lockfile? [y/n]", "❯ 1. Yes", "  2. No", ...footer]],
    [2, ["Answer with [y/n]", "Do you want to proceed?", "❯ 1. Yes", "  2. No", ...footer]],
    [1, ["Do you want to proceed?", "❯ 1. Yes [y/n]", "  2. No", ...footer]],
    [1, ["Do you want to proceed?", "❯ 1. Yes, and answer the next question", "     with [y/n]", "  2. No, and answer the next question", "     with [y/n]", ...footer]],
  ] as const) {
    assert.equal(detectPrompt([...rows], "claude")?.options.length, 2, rows[0]);
    for (let end = first + 1; end < rows.length; end++) assert.notEqual(detectPrompt(rows.slice(0, end), "claude")?.kind, "yes-no", rows.slice(0, end).join("\n"));
  }
});

test("question with multi-select footer", () => {
  const lines = ["Which checks should run?", "❯ 1. Lint", "  2. Tests", "  3. Chat about this", "Enter to confirm, a to select all, n to select none"];
  const p = detectPrompt(lines, "claude");
  assert.ok(p);
  assert.equal(p.kind, "question");
  assert.equal(p.multiSelect, true);
});

test("fingerprint ignores position, not content", () => {
  const a = detectPrompt(screen("demo-dialog"), "demo")!;
  const b = detectPrompt(["", "", ...screen("demo-dialog")], "demo")!;
  const c = detectPrompt(screen("demo-dialog").map((l) => l.replace("3. No,", "3. Never,")), "demo")!;
  assert.equal(a.fingerprint, b.fingerprint);
  assert.notEqual(a.fingerprint, c.fingerprint);
});

test("fingerprint includes the dialog's detail and ignores only the whitespace at a row's edge", () => {
  const a = detectPrompt(screen("demo-dialog"), "demo")!;
  const other = detectPrompt(screen("demo-dialog").map((l) => l.replace("rm -rf build", "rm -rf /data")), "demo")!;
  const shifted = detectPrompt(screen("demo-dialog").map((l) => l.replace("  rm -rf build", "    rm -rf build ")), "demo")!;
  const respaced = detectPrompt(screen("demo-dialog").map((l) => l.replace("rm -rf build", "rm   -rf  build")), "demo")!;
  assert.notEqual(a.fingerprint, other.fingerprint);
  assert.equal(a.fingerprint, shifted.fingerprint);
  assert.notEqual(a.fingerprint, respaced.fingerprint);
});

test("idle and non-idle screens", () => {
  assert.equal(isIdleScreen(screen("idle-claude"), "claude"), true);
  assert.equal(isIdleScreen(screen("claude-permission"), "claude"), false);
  assert.equal(isIdleScreen(["$ "], "grok"), true);
  assert.equal(isIdleScreen(["Running tests..."], "grok"), false);
  assert.equal(detectPrompt(screen("idle-claude"), "claude"), null);
});

test("a numbered list without a selection marker is not a prompt", () => {
  assert.equal(detectPrompt(["Plan:", "1. Install deps", "2. Run tests"], "claude"), null);
});

test("permission kind is decided by the title only", () => {
  const p = detectPrompt(["Notes about permission handling", "Pick one", "❯ 1. Alpha", "  2. Beta"], "demo");
  assert.ok(p);
  assert.equal(p.title, "Pick one");
  assert.equal(p.kind, "menu");
});

test("generic idle requires a prompt-shaped line", () => {
  assert.equal(isIdleScreen(["Downloading… 45%"], "grok"), false);
  assert.equal(isIdleScreen(["user@host:~$ "], "grok"), true);
  assert.equal(isIdleScreen(["$ "], "grok"), true);
  assert.equal(isIdleScreen(["> "], "grok"), true);
});

test("a composer with typed text is not idle", () => {
  assert.equal(isIdleScreen(["> a"], "claude"), false);
  assert.equal(isIdleScreen(["> "], "claude"), true);
});

test("an indented footer at the option column is not a continuation", () => {
  const p = detectPrompt(["Pick one", "❯ 1. Alpha", "  2. Beta", "  Tab to amend"], "demo");
  assert.ok(p);
  assert.deepEqual(p.options.map((o) => o.label), ["Alpha", "Beta"]);
});

const codexDialog = (rows: string[]) => [
  "Would you like to run the following command?", "",
  ...rows.map((row) => `  ${row}`), "",
  "› 1. Yes, proceed",
  "  2. No, and tell Codex what to do differently",
];

const commandPrint = (...rows: string[]) => {
  const p = detectPrompt(codexDialog(rows), "codex");
  assert.ok(p);
  assert.equal(p.commandPanel, undefined);
  return p.fingerprint;
};

test("a screen-read command keeps the whitespace inside its rows in the fingerprint", () => {
  const nbsp = String.fromCharCode(0xa0);
  const pairs: [string, string[], string[]][] = [
    ["one space inside double quotes", ['cat "report 1"'], ['cat "report  1"']],
    ["one space inside single quotes", ["cat 'report 1'"], ["cat 'report  1'"]],
    ["one space after a backslash", ["cat report\\ 1"], ["cat report\\  1"]],
    ["one space after a backtick escape", ["Get-Content report` 1"], ["Get-Content report`  1"]],
    ["one space inside a substitution inside quotes", ['echo "$(cat "report 1")"'], ['echo "$(cat "report  1")"']],
    ["one space on the next row of a quoted string", ['cat "first', 'report 1"'], ['cat "first', 'report  1"']],
    ["one space in a heredoc body", ["cat <<EOF", "report 1", "EOF"], ["cat <<EOF", "report  1", "EOF"]],
    ["one space in quotes after an apostrophe in prose", ["Read the user's file", "cat 'report 1'"], ["Read the user's file", "cat 'report  1'"]],
    ["one space in a parameter default before any quote", ['f=${file:-report 1}; cat "$f"'], ['f=${file:-report  1}; cat "$f"']],
    ["an unquoted non-breaking space", [`cat report${nbsp}1`], ["cat report 1"]],
    ["one space inside typographic quotes", ["Get-Content \u201creport 1\u201d"], ["Get-Content \u201creport  1\u201d"]],
    ["one space in an array key", ['declare -A a; a[report 1]=x; cat "${!a[@]}"'], ['declare -A a; a[report  1]=x; cat "${!a[@]}"']],
    ["one space in a command with no quoting at all", ["echo report 1"], ["echo report  1"]],
    ["one character past the length the detail shows", ["x".repeat(2100) + "a"], ["x".repeat(2100) + "b"]],
  ];
  for (const [name, one, two] of pairs) assert.notEqual(commandPrint(...one), commandPrint(...two), name);
});

test("a screen-read command keeps its fingerprint until a visible row above its options changes", () => {
  const boxed = (width: number, indent: string, rows: string[]) => {
    const row = (text: string) => `${indent}│ ${text.padEnd(width)} │`;
    return [
      `${indent}╭${"─".repeat(width + 2)}╮`, row("Would you like to run the following command?"), row(""),
      ...rows.map(row), row(""), row("› 1. Yes, proceed"), row("  2. No, and tell Codex what to do differently"),
      `${indent}╰${"─".repeat(width + 2)}╯`,
    ];
  };
  const print = (lines: string[]) => detectPrompt(lines, "codex")!.fingerprint;
  const rows = ["Read the user's file", 'cat "report  1"'];
  const narrow = print(boxed(50, "", rows));
  assert.equal(print(["", "", ...boxed(50, "", rows)]), narrow);
  assert.notEqual(print(boxed(70, "", rows)), narrow);
  assert.notEqual(print(boxed(50, "  ", rows)), narrow);
  assert.notEqual(print(boxed(50, "", ["Read the user's file", 'cat "repo', 'rt  1"'])), narrow);
});

test("a row that moves between the detail and the options changes the fingerprint", () => {
  const read = (rows: string[], options: string[]) => {
    const p = detectPrompt(["Would you like to run the following command?", "", ...rows.map((row) => `  ${row}`), "", ...options], "codex");
    assert.ok(p);
    return p;
  };
  for (const label of ["No, cancel", "No,  cancel"]) {
    const option = read(["cat file"], [`› 1. ${label}`, "  2. Yes, proceed", "  3. Other"]);
    const detail = read(["cat file", label], ["› 1. Yes, proceed", "  2. Other"]);
    assert.deepEqual(option.options.map((o) => o.label), [label, "Yes, proceed", "Other"]);
    assert.equal(option.detail, "cat file");
    assert.deepEqual(detail.options.map((o) => o.label), ["Yes, proceed", "Other"]);
    assert.equal(detail.detail, `cat file\n${label}`);
    assert.notEqual(option.fingerprint, detail.fingerprint, label);
  }
});

test("the trust dialog's identity keeps the spaces in a folder name and survives a redraw", () => {
  const path = "/srv/infinite-data/workspaces/teams/run/members/member";
  const trust = (folder: string, change = (line: string) => line) =>
    detectPrompt(screen("claude-trust").map(line => change(line.replace(path, folder))), "claude")!;
  const first = trust("/srv/my  app");
  assert.equal(first.detail, "/srv/my  app");
  const moved = trust("/srv/my  app", line => line === "❯ No, exit" ? "  No, exit" : line === "  Yes, I trust this folder" ? "❯ Yes, I trust this folder" : line);
  assert.deepEqual([first.highlighted, moved.highlighted], [0, 1]);
  assert.equal(moved.fingerprint, first.fingerprint);
  for (const marker of [" ", "❯"]) {
    const unclear = trust("/srv/my  app", line => line.replace(/^(?:❯|  )(?= ?(?:No, exit|Yes, I trust))/, marker === " " ? "  " : "❯ "));
    assert.deepEqual([unclear.highlighted, unclear.fingerprint], [undefined, first.fingerprint], `both rows start with "${marker}"`);
  }
  assert.notEqual(trust("/srv/my app").fingerprint, first.fingerprint);
  const ask = (...choices: string[]) => detectPrompt(["Quick safety check: Is this a project you created or one you trust?", "/srv/project", "", ...choices], "claude")!;
  const plain = ask("❯ No, exit", "  Yes, I trust this folder"), numbered = ask("❯ 1. No, exit", "  2. Yes, I trust this folder");
  const shown = (prompt: typeof plain) => [prompt.title, prompt.detail, prompt.options.map(option => option.label)];
  assert.deepEqual(shown(plain), shown(numbered));
  assert.notEqual(plain.fingerprint, numbered.fingerprint);
});

test("a command row in the Claude Bash panel cannot stand in for an option", () => {
  const rule = "╌".repeat(60);
  const panel = (command: string[], labels: string[]) => detectPrompt([
    "─".repeat(60), " Bash command", " Check state", rule, ...command.map(line => ` │ ${line}`), rule, "", " Do you want to proceed?",
    ...labels.map((label, index) => ` ${index ? " " : "❯"} ${index + 1}. ${label}`), "", " Esc to cancel · Tab to amend",
  ], "claude")!;
  const one = panel(["git status", "Yes"], ["Yes", "No"]), two = panel(["git status"], ["Yes", "Yes", "No"]);
  assert.equal(one.commandPanel, "claude-bash");
  assert.equal(two.commandPanel, "claude-bash");
  assert.notEqual(one.fingerprint, two.fingerprint);
});
