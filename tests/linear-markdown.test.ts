import test from "node:test";
import assert from "node:assert/strict";
import { markdownNormalized } from "../packages/host/src/linear-markdown.js";

test("markdownNormalized equates Linear round-trip rewrites outside code", () => {
  const equivalent: [string, string, string][] = [
    ["escaped brackets and punctuation", "Keep [local path omitted] and foo_bar_baz", "Keep \\[local path omitted\\] and foo\\_bar\\_baz"],
    ["triple newlines collapsed", "Para one\n\n\nPara two\n\n\n\nPara three", "Para one\n\nPara two\n\nPara three"],
    ["whitespace-only blank lines collapsed", "Para one\n   \n\t\nPara two", "Para one\n\nPara two"],
    ["trailing horizontal whitespace trimmed", "Line one   \t\nLine two\t  \n", "Line one\nLine two"],
    ["unordered list markers", "- first\n  - nested\n    - deep", "* first\n  + nested\n    * deep"],
    ["quoted list markers", "> - first\n> - second", "> * first\n> + second"],
    ["bare URL and angle/markdown autolinks", "See https://example.com/a_b.", "See [https://example.com/a\\_b](<https://example.com/a_b>)."],
    ["bare URL and angle autolink", "See https://example.com/a/b", "See <https://example.com/a/b>"],
    ["parenthesized bare URL", "(https://example.com/a)", "([https://example.com/a](<https://example.com/a>))"],
    ["balanced parens in URL", "https://en.wikipedia.org/wiki/Foo_(bar)", "[https://en.wikipedia.org/wiki/Foo_(bar)](<https://en.wikipedia.org/wiki/Foo_(bar)>)"],
    ["insignificant first-paragraph indent", "  Overview\n  line two", "Overview\nline two"],
    ["emphasis delimiter style", "Match *name* and **bold**", "Match _name_ and __bold__"],
    ["escaped spaces around math stars", "Compute 2 * 3 * 4", "Compute 2 \\* 3 \\* 4"],
    ["escaped literal tilde range", "Wait ~10 to ~20 ms", "Wait \\~10 to \\~20 ms"],
    ["escaped lone unmatched backtick", "Keep one ` tick", "Keep one \\` tick"],
    ["link with escaped punctuation in label", "See [my_docs](https://example.com/a)", "See [my\\_docs](<https://example.com/a>)"],
  ];
  for (const [label, a, b] of equivalent) {
    assert.equal(markdownNormalized(a), markdownNormalized(b), `Expected equivalence for ${label}`);
  }
});

test("markdownNormalized distinguishes active Markdown, code blocks, URL boundaries, and literal escapes", () => {
  const distinct: [string, string, string][] = [
    ["angle autolink destination boundary", "<https://example.com/a>/b", "<https://example.com/a/b>"],
    ["markdown autolink destination boundary", "[https://example.com/a](<https://example.com/a>)/b", "[https://example.com/a/b](<https://example.com/a/b>)"],
    ["bare URL vs split autolink", "https://example.com/a/b", "[https://example.com/a](<https://example.com/a>)/b"],
    ["angle autolink literal backslash", "<https://example.com/a\\_b>", "<https://example.com/a_b>"],
    ["escaped angle autolink", "<https://example.com/a>", "\\<https://example.com/a\\>"],
    ["relative link vs plain text", "[guide](guide)", "guide"],
    ["active link vs escaped opening bracket", "See [docs](https://example.com/a)", "See \\[docs\\](https://example.com/a)"],
    ["active link vs escaped parens", "See [docs](https://example.com/a)", "See [docs]\\(https://example.com/a\\)"],
    ["active link with code label vs escaped", "See [`docs`](https://example.com/a)", "See \\[`docs`\\](https://example.com/a)"],
    ["active image vs escaped image", "![alt](https://example.com/i.png)", "\\!\\[alt\\](https://example.com/i.png)"],
    ["active image vs bang plus link", "![alt](https://example.com/i.png)", "\\![alt](https://example.com/i.png)"],
    ["active emphasis vs escaped asterisks", "Match *name*", "Match \\*name\\*"],
    ["active strong vs escaped asterisks", "Match **name**", "Match \\*\\*name\\*\\*"],
    ["active underscore emphasis vs escaped", "Match _name_", "Match \\_name\\_"],
    ["active strikethrough vs escaped", "Match ~~gone~~", "Match \\~\\~gone\\~\\~"],
    ["active emphasis around code vs escaped", "Match *`code`*", "Match \\*`code`\\*"],
    ["active inline code vs escaped backticks", "Match `a.b`", "Match \\`a.b\\`"],
    ["double-backtick inline code", "Match ``c\\.d``", "Match ``c.d``"],
    ["triple-backtick inline code", "Match ```e\\.f```", "Match ```e.f```"],
    ["double-backtick inline code vs escaped", "Match ``c\\.d``", "Match \\`\\`c\\.d\\`\\`"],
    ["link target", "See [docs](https://example.com/a)", "See [docs](https://example.com/b)"],
    ["multiline inline code across ordered 2.", "Check `first\n2. a\\.b` end", "Check `first\n2. a.b` end"],
    ["multiline inline code trailing space", "Check `first   \na\\.b` end", "Check `first\na\\.b` end"],
    ["fence on unordered list-marker line", "- ~~~\n  + keep\n  ~~~", "- ~~~\n  - keep\n  ~~~"],
    ["fence on ordered list-marker line", "1. ```ts\n   + keep\n   ```", "1. ```ts\n   - keep\n   ```"],
    ["quoted fence inside list-marker line", "- > ```ts\n  > + keep\n  > ```", "- > ```ts\n  > - keep\n  > ```"],
    ["indented code on list-marker line", "-     + keep", "-     - keep"],
    ["four-space closer inside top-level fence", "```md\n    ```\n+ secret\n```", "```md\n    ```\n- secret\n```"],
    ["fenced blank lines", "```ts\na\n\n\nb\n```", "```ts\na\n\nb\n```"],
    ["fenced trailing space", "```ts\nconst x = 1;  \nb\n```", "```ts\nconst x = 1;\nb\n```"],
    ["tilde fenced list marker", "~~~ts\n* keep = 1;\n~~~", "~~~ts\n- keep = 1;\n~~~"],
    ["tilde fenced blank lines", "~~~ts\na\n\n\nb\n~~~", "~~~ts\na\n\nb\n~~~"],
    ["quoted fenced code block", "> ```ts\n> + keep\n>\n>\n> x\n> ```", "> ```ts\n> - keep\n>\n>\n> x\n> ```"],
    ["quoted fenced blank lines", "> ```ts\n> a\n>\n>\n> b\n> ```", "> ```ts\n> a\n>\n> b\n> ```"],
    ["four-space indented code marker", "Intro\n\n    + keep", "Intro\n\n    - keep"],
    ["four-space indented code blank lines", "Intro\n\n    a\n\n\n    b", "Intro\n\n    a\n\n    b"],
    ["unclosed fence trailing whitespace", "```ts\nconst x = 1;  \n\n", "```ts\nconst x = 1;\n"],
    ["nested longer fence preserved", "````md\n```\n+ keep\n```\n````", "````md\n```\n- keep\n```\n````"],
    ["nul byte cannot forge structural token", "See \0L\0docs\0H\0https://example.com\0E\0", "See [docs](https://example.com)"],
  ];
  for (const [label, a, b] of distinct) {
    assert.notEqual(markdownNormalized(a), markdownNormalized(b), `Expected difference for ${label}`);
  }
});

test("markdownNormalized handles 64 KB adversarial inputs in linear time", () => {
  const cases = [
    `${" ".repeat(60000)}x`,
    Array.from({ length: 200 }, (_, i) => "`".repeat(i + 1)).join("a"),
    "![a](https://example.com/i.png)".repeat(1800),
    "[a]([a]([b](y)".repeat(4000),
    `https://example.com/a${")".repeat(60000)}`,
    "*_~".repeat(20000),
  ];
  const started = performance.now();
  for (const input of cases) assert.equal(typeof markdownNormalized(input), "string");
  assert.ok(performance.now() - started < 2000, "64 KB adversarial inputs must normalize quickly");
});
