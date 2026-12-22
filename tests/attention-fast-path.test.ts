import test from "node:test";
import assert from "node:assert/strict";
import { cleanLine, detectPrompt } from "@infinite/attention";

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

test("detectPrompt pins a dialog only at the end of the screen, and rejects near misses", () => {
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
