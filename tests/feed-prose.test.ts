import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { FeedPostView, FeedProfile } from "@infinite/attention/feed";
import { emptySentence, plainPunctuation, stockTells, stockWords } from "../packages/host/src/feed-prose.js";
import { feedPersonas, feedPostInstructions, feedReactorLines, HttpFeedRunner } from "../packages/host/src/feed-runner.js";
import { feedSentences, feedStateLines, writeFeedPost, type FeedPostDraft } from "../packages/host/src/feed-voice.js";

const STATE = ["Finished this turn.", "This turn is finished."];

test("plainPunctuation turns sentence dashes into commas, straightens quotes and removes celebration emoji only", () => {
  const changed: [string, string][] = [
    ["Fixed the cache bug \u2014 tests pass now.", "Fixed the cache bug, tests pass now."],
    ["Fixed the cache bug\u2014tests pass now.", "Fixed the cache bug, tests pass now."],
    ["The run \u2013 all 34 cases \u2013 passed.", "The run, all 34 cases, passed."],
    ["\u2014 Fixed it \u2014", "Fixed it"],
    ["Read release.txt then build\u2014test\u2014deploy.", "Read release.txt then build, test, deploy."],
    ["Tests pass. \u2014 Then lint ran.", "Tests pass. Then lint ran."],
    ["The log said \u201Cdone\u201D and it\u2019s \u2018fine\u2019.", "The log said \"done\" and it's 'fine'."],
    ["\u{1F389} Done! \u{1F680}\u2728", "Done!"],
    ["Tests pass \u{1F389} and lint ran \u{1F64C}\u{1F3FD}.", "Tests pass and lint ran."],
    ["Tests pass.\u{1F525}Lint ran \u2B50\uFE0F too.", "Tests pass. Lint ran too."],
  ];
  for (const [text, expected] of changed) assert.equal(plainPunctuation(text), expected, text);
  const kept = [
    "Pages 3\u20135 and 7 \u2013 9 and 10\u201412 stay.",
    "It returns x - 1 and exits with -1.",
    "The duration is end - start.",
    "Phase 2 - verification - is open.",
    "I opened cache\u2014old.ts and src/a\u2014b/c.ts.",
    "Return `end \u2014 start` and `it\u2019s` as written.",
    "I deleted /build\u2014old and kept /build-old.",
    "Run git log -- src and npm run check:file-size.",
    "A read-only client uses a well-known port.",
    "All checks ran \u2705 and one failed \u274C \u26A0\uFE0F.",
    "- a list item",
  ];
  for (const text of kept) assert.equal(plainPunctuation(text), text, text);
});

test("emptySentence matches a sentence that is only an opener, an offer or a recap, and no sentence that goes on to state a fact", () => {
  const empty = [
    "Great question!", "You're absolutely right!", "Perfect!", "Done!", "Here's a summary of what I did:",
    "Let me know if you'd like me to add a test.", "I hope this helps.", "Happy to help.", "Feel free to reach out.",
    "In summary, everything is complete.", "\u{1F389} All done!", "You\u2019re right.", "That's a good point.", "Certainly!",
    "Here's the thing.", "Here are the changes:", "I'm happy to make further changes if needed.",
    "If you have any questions, just ask.", "Is there anything else you'd like me to check?", "To summarize:", "Overall, it's done.",
  ];
  for (const sentence of empty) assert.equal(emptySentence(sentence), true, sentence);
  const full = [
    "You're right, the test was wrong.", "Done so far: the lint step ran.", "In summary, the migration ran on 3 tables.",
    "Great question about the cookie in middleware.ts.", "Happy to report that all 34 tests pass.",
    "Here's what I found: the cookie was read early.", "Overall, 34 tests pass.", "Perfect forwarding is off.", "I agree.",
    "Should I delete the old migration?", "Finished this turn.", "Everything is complete.", "Yes.", "",
    "Let me know whether to delete the old table.", "Let me know which purge order wins.",
    "Happy to provide the logs, but the rollback failed.", "Is there anything else in production that depends on this table?",
    "Let me know if the rollback fails.", "Happy to provide logs from the run that corrupted 12 rows.",
    "Is there anything else we should save before dropping the table?",
  ];
  for (const sentence of full) assert.equal(emptySentence(sentence), false, sentence);
});

test("stockTells names stock words and phrases, and leaves words with a literal sense in this codebase alone", () => {
  const cases: [string, string[]][] = [
    ["I've implemented a robust, comprehensive solution.", ["robust"]],
    ["I leveraged the cache and utilised the queue.", ["leverage", "utilize"]],
    ["A North-star metric and a flywheel.", ["north star", "flywheel"]],
    ["This marks a pivotal moment for the parser.", ["pivotal", "importance puffery"]],
    ["The cache plays a vital role.", ["importance puffery"]],
    ["Studies show the cache helps.", ["weasel attribution"]],
    ["Studies  show the cache helps.", ["weasel attribution"]],
    ["Does --robust change the confidence interval?", []],
    ["Why does the README say \"This robust parser accepts every configuration file produced by the previous five releases\"?", []],
    ["Here\u2019s the thing: the cache is cold.", ["setup phrase"]],
    ["What if I told you the cache is cold?", ["setup phrase"]],
    ["It is what most people get wrong.", ["setup phrase"]],
    ["Great question, the cookie was read early.", ["chatbot residue"]],
    ["This is huge.", ["hype phrase"]],
    ["CPU utilization rose and the enhancement label stays.", []],
    ["It sets robust_mode in src/robust/leverage.ts.", []],
    ["I removed the word \"robust\" from the README.", []],
    ["You're right, the test was wrong.", []],
  ];
  for (const [text, names] of cases) assert.deepEqual(stockTells(text), names, text);
  for (const word of stockWords) assert.deepEqual(stockTells(`It is ${word} here.`), [word]);
  for (const word of ["realm", "beacon", "landscape", "elevate", "underscore", "harness", "vector", "primitive", "surface", "scaffolding"]) {
    assert.deepEqual(stockTells(`The ${word} is here.`), [], word);
  }
});

test("An agent's sentences keep their words, lose empty sentences, and lose a stock sentence only when no guard holds", () => {
  const kept: [string, string, string[]][] = [
    ["no guard holds", "I built a robust solution. The cache is warm.", ["The cache is warm."]],
    ["a correction cue", "The cache is warm. Actually, a robust retry is the goal.", ["The cache is warm.", "Actually, a robust retry is the goal."]],
    ["a limit", "The fix is not robust under load. The cache is warm.", ["The fix is not robust under load.", "The cache is warm."]],
    ["a failure", "The robust path failed. The cache is warm.", ["The robust path failed.", "The cache is warm."]],
    ["a digit", "The robust path ran 3 times. The cache is warm.", ["The robust path ran 3 times.", "The cache is warm."]],
    ["a file name", "I leveraged the cache in store.ts. The cache is warm.", ["I leveraged the cache in store.ts.", "The cache is warm."]],
    ["an identifier", "The robust path uses parse_next. A robust retryCount guard.", ["The robust path uses parse_next.", "A robust retryCount guard."]],
    ["the only sentence", "I built a robust solution.", ["I built a robust solution."]],
    ["every sentence is stock", "I built a robust solution. It is a game changer.", ["I built a robust solution.", "It is a game changer."]],
    ["an empty sentence beside the only other one", "Great question! I built a robust solution.", ["I built a robust solution."]],
    ["a quoted stock word", "I cut \"robust\" from the README. The cache is warm.", ["I cut \"robust\" from the README.", "The cache is warm."]],
    ["a dash and a curly quote", "The gap \u2013 a stale read \u2013 is closed. It\u2019s merged.", ["The gap, a stale read, is closed.", "It's merged."]],
    ["a dash in inline code and a hyphen", "The gap is `end \u2014 start` ms - it was 40.", ["The gap is end \u2014 start ms - it was 40."]],
    ["a file name with a dash", "I opened `cache\u2014old.ts`.", ["I opened cache\u2014old.ts."]],
    ["a correction behind a status mark", "All checks passed. \u274C Correction: the robust mode test hung.",
      ["All checks passed.", "\u274C Correction: the robust mode test hung."]],
    ["an offer that reports a failure", "The migration passed. Happy to provide the logs, but the rollback failed.",
      ["The migration passed.", "Happy to provide the logs, but the rollback failed."]],
    ["a real question", "Is there anything else in production that depends on this table?",
      ["Is there anything else in production that depends on this table?"]],
    ["a connective and a bare file name", "The build passed. Additionally, I deleted the Makefile.",
      ["The build passed.", "Additionally, I deleted the Makefile."]],
    ["inline code keeps its quotes", "The parser rejects `\u201Cid\u201D` but accepts `\"id\"`.", ["The parser rejects \u201Cid\u201D but accepts \"id\"."]],
    ["a question with a stock word", "The copy finished. Is the backup robust enough to restore from?",
      ["The copy finished.", "Is the backup robust enough to restore from?"]],
    ["a question about more work", "The copy finished. Is there anything else we should save before dropping the table?",
      ["The copy finished.", "Is there anything else we should save before dropping the table?"]],
    ["a quotation across sentences", "The log reads \"Setup finished. Enable robust mode.\"", ["The log reads \"Setup finished.", "Enable robust mode.\""]],
    ["a flag is no correction", "The import failed. --update, --insert and --delete are mutually exclusive.",
      ["The import failed.", "--update, --insert and --delete are mutually exclusive."]],
    ["a correction heading", "The migration succeeded.\n\n## Correction\nIt rolled back.", ["The migration succeeded.", "Correction: It rolled back."]],
    ["a heading that is no correction", "The migration succeeded.\n\n## Update\nIt took 4 minutes.", ["The migration succeeded.", "It took 4 minutes."]],
    ["an offer that names a failure", "The migration finished. Happy to provide logs from the run that corrupted 12 rows.",
      ["The migration finished.", "Happy to provide logs from the run that corrupted 12 rows."]],
    ["only empty sentences", "You're absolutely right! Happy to help. Let me know if you need anything else.", []],
  ];
  for (const [name, said, sentences] of kept) assert.deepEqual(feedSentences(said), sentences, name);

  const posts: [string, string, string, string][] = [
    ["a", "Great question! I traced the login redirect loop to middleware.ts. The session cookie was read before the refresh call returned. Let me know if you'd like me to add a test!",
      "I traced the login redirect loop to middleware.ts. The session cookie was read before the refresh call returned.",
      "I traced the login redirect loop to middleware.ts."],
    ["b", "I've implemented a robust, comprehensive solution. I moved the cookie write ahead of the redirect in auth/callback.ts. All 34 tests pass.",
      "I moved the cookie write ahead of the redirect in auth/callback.ts. All 34 tests pass.",
      "I moved the cookie write ahead of the redirect in auth/callback.ts."],
    ["i", "All checks passed. \u274C Correction: the robust mode test hung.", "\u274C Correction: the robust mode test hung.",
      "\u274C Correction: the robust mode test hung."],
    ["k", "The migration succeeded.\n\n## Correction\nIt rolled back.", "Correction: It rolled back.", "Correction: It rolled back."],
    ["m", "All checks passed. Update \u2014 the integration check failed.", "Update, the integration check failed.", "Update, the integration check failed."],
    ["l", "The import failed. --update, --insert and --delete are mutually exclusive.",
      "The import failed. --update, --insert and --delete are mutually exclusive.", "The import failed."],
    ["d", "I leveraged the existing cache to cut requests from 40 to 4.", "I leveraged the existing cache to cut requests from 40 to 4.",
      "I leveraged the existing cache to cut requests from 40 to 4."],
    ["e", "Fixed the cache bug \u2014 tests pass now.", "Fixed the cache bug, tests pass now.", "Fixed the cache bug, tests pass now."],
    ["g", "All checks passed. Correction: the integration check failed.", "Correction: the integration check failed.", "Correction: the integration check failed."],
    ["h", "\u{1F389} Done! The migration ran on 3 tables. In summary, everything is complete.", "The migration ran on 3 tables.", "The migration ran on 3 tables."],
  ];
  const turn = (said: string): FeedPostDraft => ({ kind: "session", state: "turn-finished", said });
  for (const [name, said, plain, terse] of posts) {
    assert.deepEqual(writeFeedPost("plain", "key", turn(said)), { body: plain, fromSaid: true }, name);
    assert.deepEqual(writeFeedPost("terse", "key", turn(said)), { body: terse, fromSaid: true }, name);
  }
  for (const voice of ["plain", "terse"] as const) {
    const receipt = writeFeedPost(voice, "key", turn("You're absolutely right! Happy to help. Let me know if you need anything else."));
    assert.equal(receipt.fromSaid, false);
    assert.ok(STATE.includes(receipt.body), receipt.body);
  }
  assert.deepEqual(writeFeedPost("plain", "key", turn("Great question! The cache is warm. I built a robust solution."), { picks: [2] }),
    { body: "The cache is warm.", fromSaid: true });
  const limited = "All tests pass. The fix is not robust under concurrent writes.";
  assert.equal(writeFeedPost("plain", "key", turn(limited)).body, limited);

  const direction = "Great question! Make the retry robust \u2014 then ship it. Keep the cache.";
  assert.equal(writeFeedPost("terse", "key", { kind: "entry", entry: "direction", said: direction, receipt: false }).body, direction);
  const receipt = "The robust-retry check ran \u2014 it passed. Done!";
  assert.equal(writeFeedPost("plain", "key", { kind: "entry", entry: "check", said: receipt, receipt: true }).body, receipt);
  assert.equal(writeFeedPost("plain", "key", { kind: "entry", entry: "check", said: receipt, receipt: false }).body, "The robust-retry check ran, it passed.");
});

test("Every host-written state sentence, scripted debate line and persona line passes the writing rules", () => {
  const lines = [
    ...feedStateLines(), ...Object.values(feedReactorLines).flat(), ...feedPersonas.flatMap(persona => [persona.bio, ...persona.takes]),
  ];
  assert.ok(lines.length > 100, String(lines.length));
  for (const line of lines) {
    assert.match(line, /\p{L}{2}/u);
    assert.deepEqual(stockTells(line), [], line);
    assert.equal(plainPunctuation(line), line, line);
    for (const sentence of line.split(/(?<=[.!?])\s+/)) assert.equal(emptySentence(sentence), false, sentence);
  }
});

test("The feed model instructions carry the writing rules, and a debate reply with a listed pattern is refused", async t => {
  const dir = mkdtempSync(join(tmpdir(), "feed-prose-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const apiKeyFile = join(dir, "model-key");
  writeFileSync(apiKeyFile, randomBytes(24).toString("hex"), { mode: 0o600 });
  let body = "";
  let instructions = "";
  let sent: { thread: { subject?: string }[] } = { thread: [] };
  const fetcher = (async (_url: unknown, init?: { body?: unknown }) => {
    instructions = JSON.parse(String(init?.body)).instructions;
    sent = JSON.parse(JSON.parse(String(init?.body)).input);
    const text = JSON.stringify({ body, stance: "challenge", quotePostId: null, likes: [], follows: [] });
    return new Response(JSON.stringify({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text }] }] }));
  }) as typeof fetch;
  const runner = new HttpFeedRunner({ apiKeyFile, model: "test-model", baseUrl: "http://127.0.0.1:9" }, fetcher);
  const actor = { id: "a1", handle: "test_skeptic", role: "Test engineer", origin: "swarm-persona", bio: "I run the same test twice." } as FeedProfile;
  const reply = (text: string) => {
    body = text;
    return runner.run({ actor, thread: [], topic: "Retry policy", stance: "challenge", purpose: "debate", signal: new AbortController().signal });
  };

  assert.equal((await reply("The retry check \u2014 in `queue.ts` \u2014 reads one row \u{1F680}.")).body, "The retry check, in `queue.ts`, reads one row.");
  assert.equal((await reply("The check reads one row. Does a second reader see it?")).body, "The check reads one row. Does a second reader see it?");
  for (const text of ["Return `end - start` for elapsed time.", "Does `--robust` change the confidence interval?", "The gap is end - start, and `a \u2014 b` stays."]) {
    assert.equal((await reply(text)).body, text);
  }
  const refused = [
    "Great question! The retry check reads one row.", "Fair point. The retry check reads one row.", "The retry check is robust.",
    "Here's the thing: the retry check reads one row.", "The retry check reads one row. Let me know if you want the trace.",
    "Studies show that one row is enough.", "\u{1F389}",
  ];
  for (const text of refused) await assert.rejects(reply(text), /Invalid feed response/, text);

  const titled = (label: string) => ({
    id: label, authorId: "h1", author: { handle: "lead" }, authority: "host-receipt", body: "Ready for your review.",
    linkedEntity: { kind: "team", id: "t1", projectId: "p1", label },
  }) as FeedPostView;
  body = "The check reads one row.";
  await runner.run({
    actor, thread: ["Invoice export", "Inspect /srv/data/ledger.csv", "Ask @maintainer about the export"].map(titled), stance: "challenge",
    purpose: "debate", signal: new AbortController().signal,
  });
  assert.deepEqual(sent.thread.map(post => post.subject), ["Invoice export", undefined, undefined]);
  body = "Fair point. The retry check reads one row \u2014 twice.";
  const spoken = await runner.run({ actor, thread: [], topic: "Retry policy", stance: "challenge", purpose: "space", signal: new AbortController().signal });
  assert.equal(spoken.body, "Fair point. The retry check reads one row, twice.");

  for (const word of stockWords) assert.ok(instructions.includes(word), word);
  assert.match(instructions, /Do not open with praise, agreement or a setup\./);
  assert.match(instructions, /Use no dash as punctuation and no emoji\./);
  for (const voice of ["plain", "technical", "casual", "terse"] as const) {
    assert.match(feedPostInstructions(voice), /Skip greetings, praise, offers of more help and recaps\./);
    assert.match(feedPostInstructions(voice), /names a file, a command, a number or a measured result/);
  }
  for (const text of [instructions, feedPostInstructions("plain")]) assert.equal(plainPunctuation(text), text);
});
