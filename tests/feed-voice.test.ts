import assert from "node:assert/strict";
import test from "node:test";
import { FEED_MAX_POST_LENGTH, type FeedPost, type FeedPostView } from "@infinite/attention/feed";
import { deriveOpportunities } from "../packages/host/src/feed-opportunities.js";
import { FEED_QUESTION_KEY, refuseSensitiveContext, sensitiveFeedText } from "../packages/host/src/feed-runner.js";
import {
  composeFeedPost, distill, feedPostSource, feedVoice, feedWorkStatus, writeFeedPost, type FeedPostDraft, type FeedVoice,
} from "../packages/host/src/feed-voice.js";

const VOICES: FeedVoice[] = ["plain", "technical", "casual", "terse"];
const wide = { sentences: 10, chars: 1000 };
const four = "One is done. Two is done. Three is done. Four is done.";
const long = (index: number) => `Step ${index} ${"checks the path ".repeat(7)}again.`;

test("A profile keeps one voice, taken from a different byte than its colors", () => {
  assert.deepEqual(["aa00", "aa01", "aa02", "aa03"].map(id => feedVoice(id + "c".repeat(28))), VOICES);
  assert.equal(feedVoice("0001" + "c".repeat(28)), feedVoice("ff01" + "c".repeat(28)));
  assert.ok(VOICES.includes(feedVoice("owner:you")));
});

test("distill keeps the agent's own sentences in order and removes markup, code, links, labels, retracted text and sensitive sentences", () => {
  const cases: [string, string, { sentences: number; chars: number }, string | undefined][] = [
    ["inline marks", "I fixed the **login redirect** in `auth/redirect.ts`. The handler _now_ keeps the `next` parameter.", wide,
      "I fixed the login redirect in auth/redirect.ts. The handler now keeps the next parameter."],
    ["headings, labels, lists, rules and quotes", [
      "## Summary", "", "Changes:", "- [x] Added a test for expired sessions", "- See [the spec](https://example.com/spec) for details",
      "1. Renamed `parse_next` to keep snake_case names", "", "---", "> Reviewed by the second pass.",
    ].join("\n"), wide,
    "Added a test for expired sessions. See the spec for details. Renamed parse_next to keep snake_case names."],
    ["a struck-out sentence", "~~All checks passed.~~ The integration check failed.", { sentences: 1, chars: 140 }, "The integration check failed."],
    ["a deleted span", "<del>All checks passed.</del> The integration check failed. <s>It is ready.</s>", wide, "The integration check failed."],
    ["a strike across two lines", "~~All checks\npassed.~~ The integration check failed.\n\n<del>It is\nready.</del> One case is open.", wide,
      "The integration check failed. One case is open."],
    ["an unmatched strike mark stays literal", "The range is ~~ 5 to 10 ms.", wide, "The range is ~~ 5 to 10 ms."],
    ["an unchecked item and its continuation", "- [ ] Tests passed\n  on the second run\n- [x] Lint ran clean\n* [ ] Review approved", wide,
      "Lint ran clean."],
    ["a quote and its continuation", "> All checks passed.\nas the old report said\n\nThe integration check failed.\n- > Looks good to me", wide,
      "The integration check failed."],
    ["a flattened checklist", "- [ ] Tests passed. - [x] Lint ran.", wide, "Lint ran."],
    ["a flattened checklist after a label", "Status: - [ ] Tests passed. Still red on CI. - [x] Lint ran. - Docs are next.", wide,
      "Lint ran. Docs are next."],
    ["a box without a list marker", "[ ] Tests passed.\n[x] Lint ran.", wide, "Lint ran."],
    ["a block quote element", "<blockquote>All checks passed.</blockquote> The integration check failed.", wide, "The integration check failed."],
    ["a block quote that never closes", "The integration check failed. <blockquote>All checks passed", wide, "The integration check failed."],
    ["a tag named in code", "I replaced `<del>` with `<s>` in the renderer. The page loads.", wide,
      "I replaced <del> with <s> in the renderer. The page loads."],
    ["a correction after the claim", "All checks passed. Correction: the integration check failed.", { sentences: 1, chars: 140 },
      "Correction: the integration check failed."],
    ["the last of two corrections", "All checks passed. Actually, lint failed. It is fixed now. However, the integration check still fails. I will look next.",
      wide, "However, the integration check still fails. I will look next."],
    ["a correction label on its own line", "All checks passed.\n\nCorrection:\nthe integration check failed.", wide,
      "Correction: the integration check failed."],
    ["a cue word that opens the message", "But the cache is still cold. The suite ran 12 cases.", wide,
      "But the cache is still cold. The suite ran 12 cases."],
    ["words that only look like a cue", "Updated the docs. Edit the config next. Edit-distance is 3. Butter is not a cue.", wide,
      "Updated the docs. Edit the config next. Edit-distance is 3. Butter is not a cue."],
    ["a file link", "The log is at file:///srv/app/run.log now. The suite ran 12 cases.", wide, "The suite ran 12 cases."],
    ["a credential variable", "I set OPENCODE_SERVER_PASSWORD=opaque-example-value in the shell. The server starts.", wide,
      "The server starts."],
    ["a long heading keeps its words", "### Fixed the login redirect for expired sessions\n\nIt ships behind a flag.", wide,
      "Fixed the login redirect for expired sessions. It ships behind a flag."],
    ["code, tables, images, tags and bare links", [
      "The cache now expires after 60 seconds.", "", "```ts", "const ttl = 60;", "```", "", "| Case | Result |", "| --- | --- |", "| cold | pass |",
      "", "![screenshot](https://example.com/shot.png)", "The <code>ttl</code> value is read once.<br>", "https://example.com/runs/42",
    ].join("\n"), wide, "The cache now expires after 60 seconds. The ttl value is read once."],
    ["a home path", "I moved the config. It now lives in /home/dev/projects/infinite/config.json. The tests pass.", wide,
      "I moved the config. The tests pass."],
    ["a credential on the line after its label", "I rotated the key.\n\npassword:\nexample-test-value\n\nThe form now validates the email.", wide,
      "I rotated the key. The form now validates the email."],
    ["one sentence", four, { sentences: 1, chars: 140 }, "One is done."],
    ["three sentences", four, { sentences: 3, chars: 400 }, "One is done. Two is done. Three is done."],
    ["a character limit between sentences", four, { sentences: 3, chars: 20 }, "One is done."],
    ["a first sentence longer than the limit", "The retry handler waits for the lock before it writes the journal entry.",
      { sentences: 2, chars: 30 }, "The retry handler waits for…"],
    ["nothing readable", "```\nnpm test\n```\n\nhttps://example.com/a\n\n| a | b |\n|---|---|", wide, undefined],
    ["only a credential", "api_key=example-test-value", wide, undefined],
    ["empty text", "", wide, undefined],
  ];
  for (const [name, raw, limits, expected] of cases) assert.equal(distill(raw, limits), expected, name);
});

test("sensitiveFeedText matches local file links and assignments to credential variables", () => {
  const sensitive = [
    "file:///srv/app/run.log", "see file:/C:/work/notes.txt", "DB_PASSWORD=x1", "MYSQL_PASSWD=x1", "CLIENT_SECRET = x1",
    "export GITHUB_TOKEN=\"x1\"", "AWS_CREDENTIAL=x1", "OPENAI_API_KEY=x1", "apiKey=x1", "OPENCODE_SERVER_PASSWORD=x1",
    "INFINITE_GITHUB_GRANT=x1", "INFINITE_NATIVE_TOKEN=x1", "DB_PASSWORD=1234", "max_tokens=sk-example", "max_tokens=600 and API_TOKEN=x1",
    "AUTH_TOKENS=123456", "max_tokens=123456.opaque", "see file:relative.txt",
  ];
  for (const text of sensitive) assert.equal(sensitiveFeedText(text), true, text);
  const plain = [
    "The token count is 42.", "The file: auth.ts is the entry point.", "It fails when tokens == limit.",
    "The handler maps secret => vault.", "The profile is saved.", "I set max_tokens=600.", "It uses max_output_tokens = 300 now.",
  ];
  for (const text of plain) assert.equal(sensitiveFeedText(text), false, text);
});

test("A post built from the agent's text follows the voice's budget and the entry rules", () => {
  const said = (voice: FeedVoice, text: string) => composeFeedPost(voice, "key", { kind: "session", state: "turn-finished", said: text });
  assert.equal(said("terse", four), "One is done.");
  assert.equal(said("casual", four), "One is done. Two is done.");
  assert.equal(said("plain", four), "One is done. Two is done.");
  assert.equal(said("technical", four), "One is done. Two is done. Three is done.");
  const steps = [long(1), long(2), long(3), long(4)];
  assert.equal(steps[0].length, 125);
  assert.equal(said("terse", steps.join(" ")), steps[0]);
  assert.equal(said("casual", steps.join(" ")), steps[0]);
  assert.equal(said("plain", steps.join(" ")), steps.slice(0, 2).join(" "));
  assert.equal(said("technical", steps.join(" ")), steps.slice(0, 3).join(" "));
  assert.ok(said("technical", "word ".repeat(400)).length <= FEED_MAX_POST_LENGTH);

  const entry = (voice: FeedVoice, kind: string, text: string, receipt = false) =>
    composeFeedPost(voice, "key", { kind: "entry", entry: kind, said: text, receipt });
  for (const kind of ["finding", "contract", "check", "integration"]) {
    assert.equal(entry("technical", kind, "The cache key ignores the locale."), `The cache key ignores the locale. #${kind}`);
    for (const voice of ["plain", "casual", "terse"] as const) {
      assert.equal(entry(voice, kind, "The cache key ignores the locale."), "The cache key ignores the locale.");
    }
  }
  assert.equal(entry("plain", "blocker", "The staging database refuses connections."), "The staging database refuses connections.");
  assert.equal(entry("technical", "blocker", "The staging database refuses connections."), "The staging database refuses connections. #blocker");
  assert.equal(entry("casual", "handoff", "The parser is ready for review."), "The parser is ready for review.");
  assert.equal(entry("technical", "handoff", "The parser is ready for review."), "The parser is ready for review. #handoff");
  assert.equal(entry("technical", "report", "The parser is ready for review."), "The parser is ready for review.");
  assert.equal(composeFeedPost("plain", "key", { kind: "plan-result", said: "## Result\n\nThe page size is **20** rows." }), "The page size is 20 rows.");
});

test("Chosen sentence numbers select the agent's own sentences in their original order, and anything else falls back", () => {
  const turn: FeedPostDraft = { kind: "session", state: "turn-finished", said: four };
  const body = (voice: FeedVoice, draft: FeedPostDraft, picks: unknown) =>
    writeFeedPost(voice, "key", draft, { picks: picks as number[] }).body;
  assert.deepEqual(feedPostSource("casual", turn), {
    said: four, state: "turn-finished", budget: 2, sentences: ["One is done.", "Two is done.", "Three is done.", "Four is done."],
  });
  assert.equal(feedPostSource("technical", turn)?.budget, 3);
  assert.equal(feedPostSource("plain", { kind: "session", state: "working" }), undefined);
  assert.equal(body("terse", turn, [3]), "Three is done.");
  assert.equal(body("casual", turn, [4, 1]), "One is done. Four is done.");
  assert.equal(body("technical", turn, [4, 2, 3]), "Two is done. Three is done. Four is done.");
  for (const picks of [[], [0], [5], [1, 1], [1.5], [1, 2, 3], ["1"], "1", null, undefined, { 0: 1, length: 1 }]) {
    assert.equal(body("casual", turn, picks), "One is done. Two is done.", JSON.stringify(picks));
  }
  const steps = [long(1), long(2), long(3), long(4)];
  assert.equal(body("casual", { ...turn, said: steps.join(" ") }, [4, 2]), steps[1]);
  assert.equal(body("technical", { kind: "entry", entry: "finding", said: four, receipt: false }, [2]), "Two is done. #finding");
  assert.equal(body("plain", { kind: "entry", entry: "blocker", said: four, receipt: false }, [4]), "Four is done.");
  assert.equal(feedPostSource("plain", { kind: "entry", entry: "report", report: "result", said: four, receipt: false })?.state, "result");
  assert.equal(feedPostSource("plain", { kind: "entry", entry: "finding", said: four, receipt: false })?.state, "finding");
  assert.equal(feedPostSource("plain", { kind: "wait", reason: "stalled", said: four } as FeedPostDraft), undefined);
  assert.equal(body("plain", { ...turn, said: "The key is api_key=example-test-value. The form validates the email. The page loads." }, [2]),
    "The page loads.");
  assert.deepEqual(writeFeedPost("plain", "key", turn, { picks: [1], withhold: true }),
    { body: composeFeedPost("plain", "key", { kind: "session", state: "turn-finished" }), fromSaid: false });
  assert.deepEqual(writeFeedPost("plain", "key", { kind: "session", state: "working", tool: { tool: "Bash", summary: "npm test" } }, { withhold: true }),
    { body: composeFeedPost("casual", "key", { kind: "session", state: "working" }), fromSaid: false });
});

test("A later correction starts the local text, and a choice that leaves it out falls back to the local text", () => {
  const said = "All checks passed. Correction: the integration check failed. I will rerun it.";
  const turn: FeedPostDraft = { kind: "session", state: "turn-finished", said };
  const body = (voice: FeedVoice, draft: FeedPostDraft, picks?: number[]) => writeFeedPost(voice, "key", draft, { picks }).body;
  assert.equal(body("terse", turn), "Correction: the integration check failed.");
  assert.equal(body("casual", turn), "Correction: the integration check failed. I will rerun it.");
  assert.equal(body("terse", turn, [1]), "Correction: the integration check failed.");
  assert.equal(body("casual", turn, [1, 3]), "Correction: the integration check failed. I will rerun it.");
  assert.equal(body("casual", turn, [1, 2]), "All checks passed. Correction: the integration check failed.");
  assert.equal(body("casual", turn, [2, 3]), "Correction: the integration check failed. I will rerun it.");
  assert.equal(body("terse", turn, [2]), "Correction: the integration check failed.");
  assert.equal(body("terse", turn, [3]), "I will rerun it.");
  const cut = [long(1), `However, ${long(2)}`];
  assert.equal(body("casual", { ...turn, said: cut.join(" ") }, [1, 2]), cut[1]);
  assert.equal(body("plain", { kind: "entry", entry: "report", report: "result", said, receipt: false }, [1]),
    "Correction: the integration check failed. I will rerun it.");
  for (const cue of ["Update: it failed.", "Edit - it failed.", "Retraction. It failed.", "Scratch that, it failed.", "That was wrong.",
    "Actually it failed.", "But it failed.", "(Correction: it failed.)"]) {
    assert.equal(body("terse", { ...turn, said: `All checks passed. ${cue}` }, [1]).startsWith(cue.slice(0, 4)), true, cue);
  }
});

test("A mirrored question report is refused as debate context", () => {
  const post = (sourceKey?: string) => ({ body: "Which store should hold the index?", sourceKey }) as FeedPostView;
  assert.throws(() => refuseSensitiveContext([post("abc"), post(`${FEED_QUESTION_KEY}abc`)]), /Owner decisions are excluded/);
  assert.doesNotThrow(() => refuseSensitiveContext([post("abc"), post()]));
});

test("A post without usable text states the recorded state and nothing more", () => {
  const keys = Array.from({ length: 40 }, (_, index) => `source-${index}`);
  const variants = (draft: FeedPostDraft, voice: FeedVoice = "casual") => new Set(keys.map(key => composeFeedPost(voice, key, draft)));
  const within = (draft: FeedPostDraft, allowed: string[], voice: FeedVoice = "casual") => {
    const seen = variants(draft, voice);
    assert.ok([...seen].every(body => allowed.includes(body)), [...seen].join(" | "));
    return seen;
  };
  assert.ok(within({ kind: "session", state: "working" }, ["Picking this up now.", "Working on this.", "Back at it."]).size > 1);
  within({ kind: "decision" }, ["I need your decision to continue.", "Waiting on a decision from you."]);
  within({ kind: "session", state: "provider-limit", resetsAt: "2026-01-01T14:30:00.000Z" },
    ["Hit the provider limit. Waiting for it to reset. Resets at 14:30 UTC."]);
  within({ kind: "session", state: "provider-limit" }, ["Hit the provider limit. Waiting for it to reset."]);
  within({ kind: "team", status: "blocked", reason: "The migration failed.", round: 0 } as FeedPostDraft, ["Blocked."]);
  within({ kind: "team", status: "blocked", round: 0 }, ["Blocked."]);
  for (const voice of VOICES) {
    within({ kind: "team", status: "merged", round: 0 }, ["Recorded as merged."], voice);
    within({ kind: "plan", status: "no-change" }, ["Recorded with no change."], voice);
    within({ kind: "plan", status: "achieved" }, ["Recorded as achieved."], voice);
  }
  within({ kind: "session", state: "limit-reached" }, ["Now: limit reached."]);
  within({ kind: "wait", reason: "stalled", said: "Builder passed every check." } as FeedPostDraft, ["Stalled."]);
  within({ kind: "wait", reason: "spinner-only" }, ["Still spinning with no new output."]);
  within({ kind: "wait", reason: "provider-limit", resetsAt: "2026-01-01T14:30:00.000Z" },
    ["Hit the provider limit. Waiting for it to reset. Resets at 14:30 UTC."]);
  for (const voice of VOICES) {
    assert.deepEqual(writeFeedPost(voice, "key", { kind: "plan-result", said: "```\nnpm test\n```" }), { body: "Reported a result.", fromSaid: false });
    assert.deepEqual(writeFeedPost(voice, "key", { kind: "entry", entry: "finding", said: "api_key=example-test-value", receipt: false }),
      { body: "Recorded a finding.", fromSaid: false });
  }
  within({ kind: "session", state: "turn-finished", said: "api_key=example-test-value" }, ["Finished this turn.", "This turn is finished."]);
  within({ kind: "session", state: "turn-finished", said: "```\nnpm test\n```" }, ["Finished this turn.", "This turn is finished."]);
  assert.equal(composeFeedPost("plain", "source-1", { kind: "plan", status: "planning" }),
    composeFeedPost("plain", "source-1", { kind: "plan", status: "planning" }));

  const tool = { tool: "Bash", summary: "npm test" };
  for (const voice of ["plain", "technical"] as const) {
    for (const body of variants({ kind: "session", state: "working", tool }, voice)) assert.match(body, /^[A-Z][a-z .]+\. Asked to run: npm test\.$/);
    for (const body of variants({ kind: "session", state: "working", tool: { tool: "Edit", summary: "auth.ts" } }, voice)) {
      assert.match(body, /^[A-Z][a-z .]+\. Asked to edit: auth\.ts\.$/);
    }
  }
  within({ kind: "session", state: "working", tool }, ["Picking this up now.", "Working on this.", "Back at it."]);
  within({ kind: "session", state: "working", tool: { tool: "Bash", summary: "cat /home/dev/projects/infinite/.env" } },
    ["Picking this up now.", "Working on this.", "Back at it."], "plain");

  const open = ["starting", "working", "idle", "needs-you", "waiting", "planning", "discovering", "implementing", "integrating",
    "verifying", "reviewing", "delivering", "needs-input", "paused", "blocked", "running", "unavailable", "spinner-only"];
  for (const state of open) {
    const drafts: FeedPostDraft[] = [{ kind: "session", state }, { kind: "team", status: state, round: 0 }, { kind: "plan", status: state }];
    for (const draft of drafts) {
      for (const voice of VOICES) {
        for (const body of variants(draft, voice)) {
          assert.doesNotMatch(body, /\b(?:done|fixed|shipped|passing|passed|complete|completed)\b|!/i, `${state}: ${body}`);
          assert.match(body, /^[\x20-\x7e]{1,79}$/, `${state}: ${body}`);
          assert.equal(sensitiveFeedText(body), false);
        }
      }
    }
  }
});

test("Suggestions read a status receipt by its state sentence and an agent's entry by its own text", () => {
  const statuses = [
    "planning", "discovering", "implementing", "integrating", "verifying", "reviewing", "delivering", "working", "running", "merged",
    "needs-input", "paused", "blocked", "ready-for-review", "no-change", "cancelled", "achieved", "unknown-state",
  ];
  for (const voice of VOICES) {
    for (const status of statuses) {
      for (const key of ["a", "b", "c", "d", "e", "f"]) {
        for (const round of [0, 2]) {
          const body = composeFeedPost(voice, key, { kind: "team", status, round });
          assert.equal(feedWorkStatus(body), status === "unknown-state" ? "unknown state" : status, body);
        }
      }
    }
  }
  for (const body of ["The host recorded a check result.", "Recorded a finding.", "Stalled.", "Finished this turn.", "Search results take 4 seconds to load."]) {
    assert.equal(feedWorkStatus(body), undefined, body);
  }
  const projects = [{ id: "p1", name: "Rehearsal" }];
  const post = (label: string, body: string, authority: FeedPost["authority"], kind: "team" | "goal" = "team") => ({
    id: `${label}/${body}`, body, authority, createdAt: "2026-01-01T00:00:00.000Z",
    linkedEntity: { kind, id: label, projectId: "p1", label, revision: 1 },
  }) as FeedPost;
  const ideas = (...sources: FeedPost[]) => deriveOpportunities(sources, projects).map(item => [item.kind, item.source.body]);
  assert.deepEqual(ideas(post("Tidy the parser", "Ready for your review.", "host-receipt")), [["question", "Ready for your review."]]);
  assert.deepEqual(ideas(post("Tidy the parser", "Recorded as achieved.", "host-receipt", "goal")), [["question", "Recorded as achieved."]]);
  assert.deepEqual(ideas(post("Tidy the parser", "Workers are implementing.", "host-receipt")), []);
  assert.deepEqual(ideas(post("Invoice export", "The host recorded a check result.", "host-receipt"), post("Invoice export", "Stalled.", "host-receipt")), []);
  assert.deepEqual(ideas(post("Invoice export", "Tidy the parser · check passed. #check", "host-receipt")), []);
  assert.deepEqual(ideas(post("Catalog search", "In review.", "host-receipt"), post("Catalog search", "Search results take 4 seconds to load. #finding", "agent-claim")),
    [["improvement", "Search results take 4 seconds to load. #finding"]]);
  assert.deepEqual(ideas(post("Invoice export", "Invoice export · ready for review at revision 1. #team", "host-receipt")),
    [["feature", "Invoice export · ready for review at revision 1. #team"]]);
});
