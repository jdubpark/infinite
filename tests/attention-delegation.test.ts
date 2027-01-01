import test from "node:test";
import assert from "node:assert/strict";
import type { Prompt } from "@infinite/attention";
import {
  correlates, detectPrompt, dialogCommand, hasTruncatedEvidence, mapClaudeHook, mergeScreenIntoPrompt,
  oneShotPermissionOption, truncateInput, screenDecision, initialAttention,
} from "@infinite/attention";

const dialog: Prompt = {
  id: 7,
  kind: "permission",
  title: "Would you like to run the following command?",
  detail: [
    "• Running npm run check",
    "Environment: local",
    "Reason: May I run the requested full npm run check outside the sandbox? Its tsx test runner needs a local IPC socket",
    "that the sandbox blocks.",
    "$ npm run check",
  ].join("\n"),
  options: [
    { index: 0, label: "Yes, proceed (y)", role: "accept" },
    { index: 1, label: "Yes, and don't ask again for commands that start with … (p)", role: "accept-always" },
    { index: 2, label: "No, and tell Codex what to do differently (esc)", role: "reject-with-feedback" },
  ],
  acceptsText: true,
  pinned: true,
  source: "screen",
  hash: "complete-screen-evidence",
};

test("a complete Codex command dialog exposes its one-shot option", () => {
  assert.equal(dialogCommand(dialog), "npm run check");
  assert.equal(oneShotPermissionOption(dialog), 0);
});

test("a visually wrapped command retains its full screen evidence", () => {
  const wrappedCommand = ["npm run " + String.fromCharCode(92), "check"].join("\n");
  const wrapped = { ...dialog, detail: dialog.detail?.replace("$ npm run check", `$ ${wrappedCommand}`) };
  assert.equal(dialogCommand(wrapped), wrappedCommand);
  assert.equal(oneShotPermissionOption(wrapped), 0);
});

test("one-shot review fails closed without complete and bounded evidence", () => {
  assert.equal(oneShotPermissionOption({ ...dialog, hash: undefined }), undefined);
  assert.equal(oneShotPermissionOption({ ...dialog, pinned: false }), undefined);
  assert.equal(oneShotPermissionOption({ ...dialog, pinned: undefined }), undefined);
  const twoCommands = { ...dialog, detail: `$ npm test\n${dialog.detail}` };
  assert.equal(dialogCommand(twoCommands), undefined);
  assert.equal(oneShotPermissionOption(twoCommands), undefined);
  assert.equal(oneShotPermissionOption({ ...dialog, title: "Run this command?" }), undefined);

  const truncated: Prompt = { ...dialog, detail: dialog.detail?.replace("$ npm run check", "$ npm run check…") };
  assert.equal(dialogCommand(truncated), undefined);
  assert.equal(oneShotPermissionOption(truncated), undefined);

  const hooked: Prompt = { ...dialog, source: "hook", tool: { name: "Bash", input: { command: "npm run check" }, inputComplete: true } };
  assert.deepEqual([true, undefined, false].map(pinned => oneShotPermissionOption({ ...hooked, pinned })), [0, 0, undefined],
    "the tool of a hook does not stand in for a dialog that the host recognizes on the screen");

  const incompleteHook: Prompt = {
    ...dialog,
    source: "hook",
    tool: { name: "Bash", input: { command: "npm run check" }, inputComplete: false },
  };
  assert.equal(oneShotPermissionOption(incompleteHook), undefined);
  assert.equal(oneShotPermissionOption({ ...dialog, destructive: { pattern: "rm-recursive-force" } }), undefined);
  assert.equal(oneShotPermissionOption({ ...dialog, multiSelect: true }), undefined);
  assert.equal(oneShotPermissionOption({ ...dialog, options: dialog.options.slice(0, 2) }), undefined);

  const persistentYes: Prompt = {
    ...dialog,
    options: [
      { index: 0, label: "Yes, and don't ask again for commands that start with … (p)", role: "accept-always" },
      dialog.options[2],
    ],
  };
  assert.equal(oneShotPermissionOption(persistentYes), undefined);
});

test("hook evidence cannot delegate the Code Mode account setting", () => {
  const hookPrompt: Prompt = {
    ...dialog,
    title: "Code Mode (experimental)",
    source: "hook",
    tool: { name: "Bash", input: { command: "npm run check" }, inputComplete: true },
  };
  assert.equal(oneShotPermissionOption(hookPrompt), undefined);
  assert.equal(oneShotPermissionOption({ ...hookPrompt, title: "Would you like to run this command?" }), 0);
});

const codexDialog = [
  "• Running npm run check",
  "",
  "",
  "  Would you like to run the following command?",
  "",
  "  Environment: local",
  "",
  "  Reason: May I run the requested full npm run check outside the sandbox? Its tsx test runner needs a local IPC socket",
  "  that the sandbox blocks.",
  "",
  "  $ npm run  check",
  "",
  "",
  "› 1. Yes, proceed (y)",
  "  2. Yes, and don't ask again for commands that start with `npm run  check` (p)",
  "  3. No, and tell Codex what to do differently (esc)",
  "",
  "  Press enter to confirm or esc to cancel",
];
const codexComposer = ["", "• Working (12s • esc to interrupt)", "", "› Ask Codex to do anything", "", "  ? for shortcuts"];

function screenPromptOf(lines: string[]): Prompt | undefined {
  const detected = detectPrompt(lines, "codex");
  if (!detected) return undefined;
  const { fingerprint: _fingerprint, blockStart: _start, blockEnd: _end, ...prompt } = detected;
  return { ...prompt, id: 1, source: "screen", hash: "screen-hash" };
}

test("the live Codex dialog layout is pinned and keeps its command spacing", () => {
  const prompt = screenPromptOf(codexDialog)!;
  assert.equal(prompt.pinned, true);
  assert.equal(dialogCommand(prompt), "npm run  check");
  assert.equal(oneShotPermissionOption(prompt), 0);
});

test("dialog text printed in the transcript is never delegable", () => {
  const printed = screenPromptOf([...codexDialog, ...codexComposer])!;
  assert.equal(printed.title, "Would you like to run the following command?");
  assert.equal(printed.pinned, false);
  assert.equal(oneShotPermissionOption(printed), undefined);
  const aboveYesNo = screenPromptOf([...codexDialog, "", "Overwrite the lockfile? [Y/n]"])!;
  assert.equal(aboveYesNo.kind, "yes-no");
  assert.equal(oneShotPermissionOption(aboveYesNo), undefined);
});

const questionReasonDialog = [
  "• Running node --import tsx --test tests/team-member-retire.test.ts",
  "",
  "  Would you like to run the following command?",
  "",
  "  Environment: local",
  "",
  "  Reason: May I rerun the focused retirement integration test outside the sandbox after correcting the async",
  "  inspection route?",
  "",
  "  $ node --import tsx --test tests/team-member-retire.test.ts",
  "",
  "› 1. Yes, proceed (y)",
  "  2. Yes, and don't ask again for commands that start with `node --import tsx --test` (p)",
  "  3. No, and tell Codex what to do differently (esc)",
  "",
  "  Press enter to confirm or esc to cancel",
];

test("a Codex reason phrased as a question does not displace the dialog title", () => {
  const prompt = screenPromptOf(questionReasonDialog)!;
  assert.equal(prompt.title, "Would you like to run the following command?");
  assert.equal(prompt.kind, "permission");
  assert.doesNotMatch(prompt.detail ?? "", /• Running/);
  assert.match(prompt.detail ?? "", /inspection route\?/);
  assert.equal(prompt.pinned, true);
  assert.equal(dialogCommand(prompt), "node --import tsx --test tests/team-member-retire.test.ts");
  assert.equal(oneShotPermissionOption(prompt), 0);
});

test("a long wrapped reason keeps the title inside the dialog header", () => {
  const reason = Array.from({ length: 7 }, (_, index) => `  reason line ${index + 1} of a long explanation that the terminal wrapped`);
  const prompt = screenPromptOf([
    "• Running npm run check", "", "  Would you like to run the following command?", "", "  Environment: local", "",
    ...reason, "  so may I run it outside the sandbox?", "", "  $ npm run check", "",
    "› 1. Yes, proceed (y)", "  2. Yes, and don't ask again for commands that start with `npm run check` (p)", "  3. No, and tell Codex what to do differently (esc)",
    "", "  Press enter to confirm or esc to cancel",
  ])!;
  assert.equal(prompt.title, "Would you like to run the following command?");
  assert.equal(dialogCommand(prompt), "npm run check");
  assert.equal(oneShotPermissionOption(prompt), 0);
});

test("a Claude dialog still takes its bottom question as the title", () => {
  const prompt = screenPromptOf([
    "╭──────────────────────────────╮",
    "│ Bash command                 │",
    "│ npm test                     │",
    "│ Does the suite pass locally? │",
    "│ Do you want to proceed?      │",
    "│ ❯ 1. Yes                     │",
    "│   2. Yes, and don't ask again for similar commands in this project │",
    "│   3. No, and tell Claude what to do differently (esc) │",
    "╰──────────────────────────────╯",
  ])!;
  assert.equal(prompt.title, "Do you want to proceed?");
  assert.match(prompt.detail ?? "", /Does the suite pass locally\?/);
});

const rule = "╌".repeat(120);
const persistent = "Yes, and don’t ask again for: python3 *";
function bashPanel(command: string, labels = ["Yes", persistent, "No"]) {
  return [
    "─".repeat(120), " Bash command", " Check state", rule,
    ...command.split("\n").map(line => ` │ ${line}`), rule,
    " This command requires approval", "", " Do you want to proceed?",
    ...labels.map((label, i) => ` ${i ? " " : "❯"} ${i + 1}. ${label}`),
    "", " Esc to cancel · Tab to amend",
  ];
}

test("a Claude Bash permission keeps its identity through activity redraws and changes with the panel", () => {
  const panel = bashPanel("git status");
  const read = (lines: string[], marker = "●") =>
    detectPrompt(["old output", `${marker} Checking state`, "⎿ $ git status", "", ...lines], "claude")!;
  const prompt = read(panel);
  const opened = screenDecision(initialAttention("2026-01-01", false), prompt, false, true, "2026-01-01");
  assert.equal(opened.kind === "open" && opened.open.commandPanel, "claude-bash");
  assert.equal(read(panel, " ").fingerprint, prompt.fingerprint);
  assert.equal(prompt.detail, ["Bash command", "Check state", "", "git status", "", "This command requires approval"].join("\n"));
  for (const [before, after] of [
    ["git status", "git diff"], ["Check state", "Review changes"],
    ["requires approval", "may modify files"], ["python3 *", "python3 -V"],
  ]) {
    assert.notEqual(read(panel.map(line => line.replace(before, after))).fingerprint, prompt.fingerprint, before);
  }
  const quoted = `cat <<'END'\nBash command\n${rule}\n\n  quoted\nEND`;
  const twoChoices = bashPanel(quoted, ["Yes", "No"]);
  const multiline = read(twoChoices);
  assert.equal(read(twoChoices, " ").fingerprint, multiline.fingerprint);
  assert.ok(multiline.detail?.includes(quoted));
  assert.notEqual(multiline.fingerprint, read(twoChoices.map(line => line.replace("  quoted", " quoted"))).fingerprint);
  const long = "x".repeat(2100);
  const clipped = read(bashPanel(long + "a"));
  assert.ok(hasTruncatedEvidence(clipped.detail));
  assert.equal(clipped.detail, read(bashPanel(long + "b")).detail);
  assert.notEqual(clipped.fingerprint, read(bashPanel(long + "b")).fingerprint);
  const withoutTopRule = panel.slice(1);
  assert.equal(read(withoutTopRule).commandPanel, undefined);
  assert.notEqual(read(withoutTopRule, " ").fingerprint, read(withoutTopRule).fingerprint);
  for (const incomplete of [panel.filter(line => line !== rule), panel.map(line => line.replace(" │ ", " "))]) {
    assert.equal(read(incomplete).commandPanel, undefined);
    assert.equal(read(incomplete, " ").fingerprint, read(incomplete).fingerprint);
    assert.doesNotMatch(read(incomplete).detail ?? "", /old output|Checking state/);
    assert.notEqual(read(incomplete.map(line => line.replace("git status", "git diff"))).fingerprint, read(incomplete).fingerprint);
  }
  assert.equal(oneShotPermissionOption({ ...prompt, id: 1, source: "screen", hash: prompt.fingerprint }), undefined);
  const incomplete = bashPanel(["git reset --hard", ...Array(15).fill("echo ok")].join("\n")).slice(1);
  assert.equal(read(incomplete).commandPanel, undefined);
  const wrapped = panel.flatMap(line => line.includes("requires approval") ? [line, " continuation"] : [line]);
  assert.equal(read(wrapped).commandPanel, undefined);
});

test("a Claude dialog keeps one identity while the pending tool marker above it blinks", () => {
  const transcript = (marker: string) => [
    "● Reading the run history before replanning.", "",
    `${marker} Listing retained member workspaces`, "  ⎿  $ ls -la members/ 2>&1; ls scratch/ 2>&1", "",
  ];
  const footer = ["", " Esc to cancel · Tab to amend"];
  const bash = [
    "─".repeat(120), " Bash command", " List retained member workspaces", rule,
    " │ ls -la members/ 2>&1; ls", " │ scratch/ 2>&1", rule,
    " Do you want to proceed?", " ❯ 1. Yes", "   2. Yes, and don’t ask again for: ls *", "   3. No", ...footer,
  ];
  const edit = [
    "─".repeat(120), " Edit file", " src/app.ts", rule, " 1 -old", " 1 +new", rule,
    " Do you want to make this edit to app.ts?", " ❯ 1. Yes", "   2. Yes, allow all edits during this session (shift+tab)", "   3. No", ...footer,
  ];
  const read = (dialog: string[], marker = "●") => detectPrompt([...transcript(marker), ...dialog], "claude")!;

  const prompt = read(bash);
  assert.equal(prompt.commandPanel, "claude-bash");
  assert.equal(prompt.pinned, true);
  assert.equal(prompt.detail, ["Bash command", "List retained member workspaces", "", "ls -la members/ 2>&1; ls", "scratch/ 2>&1"].join("\n"));
  assert.equal(read(bash, " ").fingerprint, prompt.fingerprint);
  assert.notEqual(read(bash.map(line => line.replace("scratch/", "members/"))).fingerprint, prompt.fingerprint);
  assert.notEqual(read(bash.flatMap(line => line.startsWith(" Do you") ? [" This command requires approval", "", line] : [line])).fingerprint, prompt.fingerprint);

  const other = read(edit);
  assert.equal(other.commandPanel, undefined);
  assert.equal(other.title, "Do you want to make this edit to app.ts?");
  assert.equal(other.detail, ["Edit file", "src/app.ts", rule, "1 -old", "1 +new", rule].join("\n"));
  assert.equal(read(edit, " ").fingerprint, other.fingerprint);
  assert.notEqual(read(edit.map(line => line.replace("+new", "+newer"))).fingerprint, other.fingerprint);

  const divided = ["─".repeat(120), " Which database?", ` ${"─".repeat(118)}`, " ❯ 1. PostgreSQL", "   2. SQLite", "   3. Other", "", " Enter to select"];
  const asked = read(divided);
  assert.equal(asked.title, "Which database?");
  assert.equal(asked.kind, "question");
  assert.ok(correlates({ title: "Which database?" }, asked));
  assert.equal(read(divided, " ").fingerprint, asked.fingerprint);
});

test("only a separate Yes can approve a complete Claude Bash hook with a persistent choice", () => {
  function merged(command: string, labels?: string[]) {
    const [hook] = mapClaudeHook({ hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command } });
    assert.ok(hook.kind === "prompt-open");
    const screen = detectPrompt(bashPanel(command, labels), "claude")!;
    assert.ok(correlates(hook.prompt, screen));
    return mergeScreenIntoPrompt(hook.prompt, screen, screen.fingerprint);
  }
  const command = "python3 -V";
  const prompt = merged(command);
  assert.equal(prompt.commandPanel, "claude-bash");
  assert.equal(oneShotPermissionOption(prompt), 0);
  assert.deepEqual(prompt.options[1], { index: 1, label: persistent, role: "accept-always" });
  assert.equal(oneShotPermissionOption(merged(command, [persistent, "No"])), undefined);
  assert.equal(oneShotPermissionOption(merged("rm -rf build")), undefined);
});

test("a dialog whose detail runs past the parser's cap is marked truncated and never qualifies", () => {
  const filler = Array.from({ length: 8 }, (_, index) => `  Reason line ${index + 1}: ${"x".repeat(230)}`);
  const prompt = screenPromptOf([
    "  Would you like to run the following command?", "", "  Environment: local", "", ...filler, "",
    "  $ npm run check && npm run release:promote --tag production", "",
    "› 1. Yes, proceed (y)", "  2. Yes, and don't ask again for commands that start with `npm run check` (p)", "  3. No, and tell Codex what to do differently (esc)",
    "", "  Press enter to confirm or esc to cancel",
  ])!;
  assert.equal(prompt.title, "Would you like to run the following command?");
  assert.match(prompt.detail ?? "", /… \[\+\d+ chars\]$/);
  assert.equal(dialogCommand(prompt), undefined, "a cut command is not a complete command");
  assert.equal(oneShotPermissionOption(prompt), undefined);
});

test("array truncation detection accepts untruncated 50-item arrays and rejects truncated top-level and nested arrays", () => {
  const hookPrompt = (input: Record<string, unknown>): Prompt => ({
    ...dialog,
    source: "hook",
    tool: { name: "MultiEdit", input: JSON.parse(JSON.stringify(input)) as Record<string, unknown>, inputComplete: true },
  });

  const exact50 = truncateInput({ edits: Array.from({ length: 50 }, (_, i) => ({ old_string: String(i), new_string: "x" })) });
  assert.equal(hasTruncatedEvidence(exact50), false);
  assert.equal(oneShotPermissionOption(hookPrompt(exact50)), 0);

  const truncated51 = truncateInput({ edits: Array.from({ length: 51 }, (_, i) => ({ old_string: String(i), new_string: "x" })) });
  assert.equal(hasTruncatedEvidence(truncated51), true);
  assert.equal(oneShotPermissionOption(hookPrompt(truncated51)), undefined);

  const nestedExact = truncateInput({
    batch: { groups: [{ items: Array.from({ length: 50 }, (_, i) => i) }] },
    matrix: [Array.from({ length: 50 }, (_, i) => i)],
  });
  assert.equal(hasTruncatedEvidence(nestedExact), false);
  assert.equal(oneShotPermissionOption(hookPrompt(nestedExact)), 0);

  const nestedObjectTruncated = truncateInput({
    batch: { groups: [{ items: Array.from({ length: 51 }, (_, i) => i) }] },
  });
  assert.equal(hasTruncatedEvidence(nestedObjectTruncated), true);
  assert.equal(oneShotPermissionOption(hookPrompt(nestedObjectTruncated)), undefined);

  const nestedArrayTruncated = truncateInput({
    matrix: [[Array.from({ length: 51 }, (_, i) => i)]],
  });
  assert.equal(hasTruncatedEvidence(nestedArrayTruncated), true);
  assert.equal(oneShotPermissionOption(hookPrompt(nestedArrayTruncated)), undefined);

  const collapsed = truncateInput({
    items: Array.from({ length: 51 }, () => ({ a: "x".repeat(200), b: "y".repeat(200) })),
  });
  assert.equal(hasTruncatedEvidence(collapsed), true);
  assert.equal(oneShotPermissionOption(hookPrompt(collapsed)), undefined);
  assert.equal(hasTruncatedEvidence({ nested: { note: "abc … [+5 chars]" } }), true);
  assert.equal(hasTruncatedEvidence({ nested: "[truncated]" }), true);

  const markerLikeObject = { metadata: { "[truncated]": true, omitted: 1 } };
  assert.equal(hasTruncatedEvidence(markerLikeObject), false);
  assert.equal(oneShotPermissionOption(hookPrompt(markerLikeObject)), 0);

  const shortArrayWithMarkerObject = { items: [{ "[truncated]": true, omitted: 1 }] };
  assert.equal(hasTruncatedEvidence(shortArrayWithMarkerObject), false);
  assert.equal(oneShotPermissionOption(hookPrompt(shortArrayWithMarkerObject)), 0);
});
