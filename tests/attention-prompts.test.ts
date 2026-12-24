import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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

test("fingerprint includes the dialog's detail, normalised", () => {
  const a = detectPrompt(screen("demo-dialog"), "demo")!;
  const other = detectPrompt(screen("demo-dialog").map((l) => l.replace("rm -rf build", "rm -rf /data")), "demo")!;
  const respaced = detectPrompt(screen("demo-dialog").map((l) => l.replace("  rm -rf build", "    rm   -rf  build ")), "demo")!;
  assert.notEqual(a.fingerprint, other.fingerprint);
  assert.equal(a.fingerprint, respaced.fingerprint);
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

const codexCommand = (...rows: string[]) =>
  detectPrompt(screen("codex-command").flatMap(line => line === "  npm test" ? rows.map(row => `  ${row}`) : [line]), "codex")!;

test("a screen-read command keeps the spacing that can change its arguments", () => {
  const differ: Array<[string[], string[]]> = [
    [['cat "report 1"'], ['cat "report  1"']],
    [["cat 'report 1'"], ["cat 'report  1'"]],
    [["cat report\\ 1"], ["cat report\\  1"]],
    [['cat "$(printf \'%s\' "report 1")"'], ['cat "$(printf \'%s\' "report  1")"']],
    [["cat $'it\\'s 1'"], ["cat $'it\\'s  1'"]],
    [[`cat report${String.fromCharCode(0xa0)}1`], ["cat report 1"]],
    [['git commit -m "first line', 'report 1"'], ['git commit -m "first line', 'report  1"']],
    [["cat <<EOF", "report 1", "EOF"], ["cat <<EOF", "report  1", "EOF"]],
  ];
  for (const [a, b] of differ) {
    assert.notEqual(codexCommand(...a).fingerprint, codexCommand(...b).fingerprint, a.join("\n"));
  }
  const same: Array<[string, string]> = [
    ['cat   "report 1"   -n', 'cat "report 1" -n'],
    ['cat "$(printf \'%s\' "report 1")"   -n', 'cat "$(printf \'%s\' "report 1")" -n'],
    ["npm run  check", "npm run check"],
  ];
  for (const [a, b] of same) {
    assert.equal(codexCommand(a).fingerprint, codexCommand(b).fingerprint, a);
  }
});

test("a screen-read fingerprint reads the whole detail past the display limit", () => {
  const long = "x".repeat(2100);
  const a = codexCommand(`cat "${long}" "a  b" "c d"`);
  const b = codexCommand(`cat "${long}" "a b" "c  d"`);
  assert.equal(a.detail, b.detail);
  assert.notEqual(a.fingerprint, b.fingerprint);
});

const boxedCommand = (rows: string[], options: { widen?: number; heading?: string; blankRows?: number } = {}) => {
  const { widen = 0, heading = "Bash command", blankRows = 0 } = options;
  const lines = screen("claude-permission").flatMap(line => {
    if (line.startsWith("╭")) return [line, ...Array(blankRows).fill(`│${" ".repeat(line.length - 2)}│`)];
    if (line.includes("Bash command")) return [`│ ${heading}`.padEnd(line.length - 1) + "│"];
    if (line.includes("rm -rf build")) return rows.map(row => `│   ${row}`.padEnd(line.length - 1) + "│");
    return [line];
  });
  return detectPrompt(lines.map(line => line.startsWith("│")
    ? `${line.slice(0, -1)}${" ".repeat(widen)}│`
    : /^[╭╰]/.test(line) ? `${line.slice(0, -1)}${"─".repeat(widen)}${line.slice(-1)}` : line), "claude")!;
};

test("a boxed dialog keeps its fingerprint when only its width changes and a moved row break is a new prompt", () => {
  const command = 'cat "report  1"';
  assert.equal(boxedCommand([command]).fingerprint, boxedCommand([command], { widen: 20 }).fingerprint);
  const heading = "Bash command for the project's report";
  const headed = boxedCommand([command], { heading }).fingerprint;
  assert.equal(headed, boxedCommand([command], { heading, widen: 20 }).fingerprint);
  assert.equal(headed, boxedCommand([command], { heading, blankRows: 2 }).fingerprint);
  assert.notEqual(boxedCommand(["rm -rf build", "/"]).fingerprint, boxedCommand(["rm -rf build /"]).fingerprint);
  assert.notEqual(boxedCommand([command]).fingerprint, boxedCommand(['cat "report 1"']).fingerprint);
});
