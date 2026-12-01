import test from "node:test";
import assert from "node:assert/strict";
import { cleanLine, detectPrompt } from "@infinite/attention";

function referenceCompact(line: string): string {
  return line.replace(/[^a-z0-9]/gi, "").toLowerCase();
}

function referenceCleanLine(line: string): string {
  return line.replace(/^[\s│┃]+|[\s│┃]+$/g, "");
}

test("cleanLine matches reference regex for ASCII, box borders, control chars, and Unicode whitespace", () => {
  const inputs = [
    "",
    "   ",
    "\t\r\n\v\f ",
    "plain text",
    "  leading and trailing  ",
    "│ boxed content │",
    "┃ heavy box ┃",
    "  │  padded box  ┃  ",
    "│┃│┃",
    "\u00a0nbsp around\u00a0",
    "\u2000en quad\u200a",
    "\u3000ideographic\u3000",
    "\ufeffbom prefix",
    "trailing bom\ufeff",
    "\u2028line sep\u2029",
    "│ \u00a0mixed unicode\u2000 │",
    "\x1b[31mcolored\x1b[0m",
    "\x00null-bounded\x07",
    "─horizontal rule─",
    "Thinking…",
    "❯ 1. Yes",
    "hello 世界",
  ];
  for (const input of inputs) {
    assert.equal(cleanLine(input), referenceCleanLine(input), `cleanLine(${JSON.stringify(input)})`);
  }
});

test("detectPrompt handles workspace trust with varied punctuation and casing", () => {
  const screen = [
    "  /home/dev/projects/infinite",
    "  Quick safety check: Is this a project you created or one you trust?",
    "  ❯ Yes, I TRUST this folder!",
    "    No, exit...",
  ];
  assert.equal(referenceCompact("Yes, I TRUST this folder!"), "yesitrustthisfolder");
  assert.equal(referenceCompact("No, exit..."), "noexit");
  const prompt = detectPrompt(screen, "claude");
  assert.ok(prompt);
  assert.equal(prompt.kind, "permission");
  assert.equal(prompt.title, "Quick safety check: Is this a project you created or one you trust?");
  assert.equal(prompt.detail, "/home/dev/projects/infinite");
  assert.deepEqual(prompt.options, [
    { index: 0, label: "Yes, I trust this folder", role: "accept" },
    { index: 1, label: "No, exit", role: "reject" },
  ]);
  assert.equal(prompt.highlighted, 0);
  assert.equal(prompt.pinned, true);

  const reversed = [
    "  Is this a project you created or one you trust?",
    "    No, exit",
    "  ❯ Yes, I trust this folder",
    "  Enter to confirm",
  ];
  const revPrompt = detectPrompt(reversed, "claude");
  assert.ok(revPrompt);
  assert.equal(revPrompt.options[0].label, "No, exit");
  assert.equal(revPrompt.highlighted, 1);
  assert.equal(revPrompt.pinned, true);

  const unpinned = [
    "  Is this a project you created or one you trust?",
    "  ❯ Yes, I trust this folder",
    "    No, exit",
    "  Some trailing log output",
  ];
  const unpinnedPrompt = detectPrompt(unpinned, "claude");
  assert.ok(unpinnedPrompt);
  assert.equal(unpinnedPrompt.pinned, false);
});

test("detectPrompt handles numbered menus, questions, code mode confirmation, yes-no, and non-prompts", () => {
  const permission = detectPrompt([
    "│ Do you want to proceed? │",
    "│ ❯ 1. Yes │",
    "│   2. No │",
    "  Esc to cancel",
  ], "claude");
  assert.ok(permission);
  assert.equal(permission.kind, "permission");
  assert.equal(permission.highlighted, 0);
  assert.equal(permission.pinned, true);

  const question = detectPrompt([
    "Pick an option?",
    "  1. Alpha",
    "❯ 2. Chat about this",
    "Trailing line",
  ], "claude");
  assert.ok(question);
  assert.equal(question.kind, "question");
  assert.equal(question.highlighted, 1);
  assert.equal(question.pinned, false);

  const codeMode = detectPrompt([
    "Code Mode (experimental)",
    "In Code Mode, Claude writes JS.",
    "❯ No, start without it",
    "  Yes, turn on Code Mode",
    "Tell us how it goes with /feedback",
    "Enter to confirm · Esc to start without it",
  ], "claude");
  assert.ok(codeMode);
  assert.equal(codeMode.kind, "permission");
  assert.equal(codeMode.title, "Code Mode (experimental)");
  assert.equal(codeMode.highlighted, 0);
  assert.equal(codeMode.pinned, true);

  const yesNo = detectPrompt(["Proceed with deploy? [y/N]"], "opencode");
  assert.ok(yesNo);
  assert.equal(yesNo.kind, "yes-no");
  assert.equal(yesNo.title, "Proceed with deploy? [y/N]");

  assert.equal(detectPrompt(["Normal terminal output", "1. Not highlighted", "2. Also plain"], "claude"), null);
  assert.equal(detectPrompt(["Code Mode (experimental)", "Transcript text without options"], "claude"), null);
  assert.equal(detectPrompt(["Yes, I trust this folder", "Missing no-exit option"], "claude"), null);
  assert.equal(detectPrompt([
    "Is this a project you created or one you trust?",
    "❯ Yes, I trust this folder 2",
    "  No, exit",
  ], "claude"), null);
  assert.equal(detectPrompt([
    "Is this a project you created or one you trust?",
    "❯ Yes, I trust this folder",
    "  No, exit now",
  ], "claude"), null);
});
