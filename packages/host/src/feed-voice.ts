import { FEED_MAX_POST_LENGTH } from "@infinite/attention/feed";
import { emptySentence, failureWords, plainPunctuation, stockTells } from "./feed-prose.js";
import { feedPicks, sensitiveFeedText } from "./feed-runner.js";

export type FeedVoice = "plain" | "technical" | "casual" | "terse";
export type FeedTextLimits = { sentences: number; chars: number };
export type FeedPostOptions = { picks?: readonly number[]; withhold?: boolean };

export type FeedPostDraft =
  | { kind: "session"; state: string; said?: string; tool?: { tool: string; summary: string }; resetsAt?: string }
  | { kind: "team"; status: string; round: number }
  | { kind: "plan"; status: string }
  | { kind: "plan-result"; said: string }
  | { kind: "entry"; entry: string; report?: string; said: string; receipt: boolean }
  | { kind: "wait"; reason: string; resetsAt?: string }
  | { kind: "decision" };

const WRITER_SOURCE: FeedTextLimits = { sentences: 60, chars: 4000 };

const VOICES: readonly FeedVoice[] = ["plain", "technical", "casual", "terse"];
const BUDGETS: Record<FeedVoice, FeedTextLimits> = {
  terse: { sentences: 1, chars: 140 },
  casual: { sentences: 2, chars: 240 },
  plain: { sentences: 2, chars: 280 },
  technical: { sentences: 3, chars: 400 },
};
const MAX_SOURCE = 16_000;
const GAP = String.fromCharCode(1);
const SHIELD = String.fromCharCode(2);
const SHIELD_END = String.fromCharCode(3);
const SHIELDED = /[\u2013\u2014\u2018-\u201F\u2728\u2B50\uFE0F\u{1F300}-\u{1FAFF}]/gu;
const SHIELD_CODE = new RegExp(`${SHIELD}([0-9a-z]+)${SHIELD_END}`, "g");
const TABLE_RULE = /^\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?$/;
const TAGGED = new Set(["finding", "blocker", "handoff", "contract", "check", "integration"]);
const REPAIRABLE = new Set(["planning", "discovering", "implementing", "integrating", "verifying", "reviewing", "delivering"]);

const LIMIT = ["Hit the provider limit. Waiting for it to reset."];
const SPINNER = ["Still spinning with no new output."];
const SESSION: Record<string, readonly string[]> = {
  starting: ["Starting up."],
  working: ["Picking this up now.", "Working on this.", "Back at it."],
  "turn-finished": ["Finished this turn.", "This turn is finished."],
  idle: ["Idle for now."],
  "needs-you": ["Waiting on you before I continue.", "I need your answer to continue."],
  waiting: ["Waiting for an answer before I continue.", "Paused until I hear back."],
  exited: ["This session has ended."],
  unavailable: ["The host lost contact with this session."],
  "recording-error": ["The host could not record this session."],
  "provider-limit": LIMIT,
  "spinner-only": SPINNER,
};
const WORK: Record<string, readonly string[]> = {
  planning: ["Planning the work.", "Splitting this into tasks."],
  discovering: ["Reading the code before we change it.", "Looking through the code first."],
  implementing: ["Workers are implementing.", "Implementation is under way."],
  integrating: ["Integrating the workers' changes.", "Bringing the workers' changes together."],
  verifying: ["Running the checks.", "Checks are running."],
  reviewing: ["In review.", "Review is under way."],
  delivering: ["Delivering the change.", "Delivery is under way."],
  working: ["Work is under way.", "Working on this."],
  running: ["The goal is running.", "Working toward the goal."],
  merged: ["Recorded as merged."],
  "needs-input": ["Waiting on your input.", "I need your input to continue."],
  paused: ["Paused."],
  blocked: ["Blocked."],
  "ready-for-review": ["Ready for your review.", "This is ready for you to review."],
  "no-change": ["Recorded with no change."],
  cancelled: ["Cancelled."],
  achieved: ["Recorded as achieved."],
};
const WAIT: Record<string, readonly string[]> = {
  stalled: ["Stalled."],
  "spinner-only": SPINNER,
  "provider-limit": LIMIT,
};
const DECISION = ["I need your decision to continue.", "Waiting on a decision from you."];
const ENTRY: Record<string, string> = {
  finding: "a finding", blocker: "a blocker", handoff: "a handoff", contract: "a contract",
  check: "a check result", integration: "an integration", report: "a report", direction: "a direction",
};

function hash(text: string): number {
  let value = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) value = Math.imul(value ^ text.charCodeAt(index), 0x01000193);
  return value >>> 0;
}

export function feedVoice(profileId: string): FeedVoice {
  const byte = /^[0-9a-f]{4}/i.test(profileId) ? Number.parseInt(profileId.slice(2, 4), 16) : hash(profileId);
  return VOICES[byte % VOICES.length];
}

const HTML_TAG = new RegExp(`</?(?:${[
  "a", "b", "i", "u", "em", "strong", "br", "p", "div", "span", "details", "summary", "code", "pre", "kbd", "sub", "sup",
  "img", "h[1-6]", "ul", "ol", "li", "table", "thead", "tbody", "tr", "td", "th", "blockquote", "hr", "del", "ins", "mark",
  "small", "center", "font",
].join("|")})\\b[^<>]*>`, "gi");

const STRUCK = /~~(?=\S)(.+?)(?<=\S)~~/g;
const SET_ASIDE = /(`+[^`]*`+)|<(del|s|strike|blockquote)\b[^<>]*>[\s\S]*?(?:<\/\2\s*>|$)/gi;
const BULLET = String.raw`(?:[-*+•]|\d{1,3}[.)])`;
const BOX = String.raw`\[[ xX]\](?:\s+|$)`;
const ITEM = new RegExp(`^(?:${BULLET}\\s+(${BOX})?|(${BOX}))`);
const INLINE_ITEM = new RegExp([
  String.raw`[ \t]+(?=${BULLET}[ \t]+\[[ xX]\][ \t])`,
  String.raw`(?<![-*+•\s]|\d[.)])[ \t]+(?=\[[ xX]\][ \t])`,
  String.raw`(?<=[.!?…:;])[ \t]+(?=[-*+•][ \t]+\S)`,
].join("|"), "g");
const CUE = /^(?:[\s"'(\[*_]|\p{Extended_Pictographic}|\uFE0F)*(?:(?:correction|update|edit|retraction)(?:\s*[:,.!]|\s+[–—-]\s)|(?:actually|however|but|scratch that|that was wrong)(?![\p{L}\p{N}_]))/iu;
const LIMITED = new RegExp(`(?<![\\p{L}\\p{N}_])(?:${[
  "not", "no", "never", "without", "except", "only", "unless", "still", "yet", "but", "however", "although", ...failureWords,
].join("|")})(?![\\p{L}\\p{N}_])|n't(?![\\p{L}\\p{N}_])`, "iu");
const CONCRETE = /\d|[\p{L}\p{N}][._/][\p{L}\p{N}]|\p{Ll}\p{Lu}|(?<!\S)--?[A-Za-z]|(?<![\p{L}\p{N}_])(?:[A-Z]{2,}|Makefile|Dockerfile|Gemfile|Procfile|Jenkinsfile|Rakefile)(?![\p{L}\p{N}_])/u;

function prose(text: string): string {
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\((?:[^()]|\([^()]*\))*\)/g, "$1")
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1")
    .replace(HTML_TAG, " ")
    .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, "$1")
    .replace(/(?<![\w_])__(?=\S)([^_]*\s[^_]*)(?<=\S)__(?![\w_])/g, "$1")
    .replace(/(?<![\w*])\*(?=\S)([^*]+?)(?<=\S)\*(?![\w*])/g, "$1")
    .replace(/(?<![\w_])_(?=\S)([^_]+?)(?<=\S)_(?![\w_])/g, "$1");
}

function inline(text: string): string {
  return text.replace(STRUCK, " ").split(/(`+[^`]*`+)/).map((part, index) => index % 2 ? part.replace(SHIELDED, mark => `${SHIELD}${(mark.codePointAt(0) ?? 0).toString(36)}${SHIELD_END}`) : prose(part)).join("")
    .replace(/`+/g, "")
    .replace(/<?\b(?:https?:\/\/|www\.)[^\s<>()\]]*[^\s<>()\].,;:!?'"]>?/gi, GAP)
    .replace(/\s+/g, " ")
    .trim();
}

const wordCount = (text: string) => text.split(" ").filter(Boolean).length;

type Block = { text: string; label: boolean };

function blocks(raw: string): Block[] {
  const lines = raw.slice(0, MAX_SOURCE).replace(/<!--[\s\S]*?-->/g, " ").replace(SET_ASIDE, (_, code?: string) => code ?? " ")
    .replace(/[\x00-\x09\x0b-\x1f\x7f]/g, " ").replace(INLINE_ITEM, "\n").split("\n");
  const out: Block[] = [];
  let open = "";
  let fence: string | undefined;
  let sealed = false;
  let table = false;
  let dropping = false;
  const flush = () => {
    const text = open.replace(STRUCK, " ").replace(/\s+/g, " ").trim();
    if (text) out.push({ text, label: false });
    open = "";
  };
  for (const [index, source] of lines.entries()) {
    const line = source.trim();
    if (fence) {
      if (line.startsWith(fence)) fence = undefined;
      continue;
    }
    if (sealed) {
      sealed = !line.includes("-----END ");
      continue;
    }
    const mark = /^(?:`{3,}|~{3,})/.exec(line)?.[0];
    if (mark) {
      flush();
      if (!line.slice(mark.length).includes(mark.slice(0, 3))) fence = mark.slice(0, 3);
      continue;
    }
    if (line.includes("-----BEGIN ")) {
      flush();
      sealed = !line.includes("-----END ");
      continue;
    }
    if (!line || /^(?:[-*_]\s*){3,}$|^={3,}$/.test(line)) {
      flush();
      table = false;
      dropping = false;
      continue;
    }
    const next = lines[index + 1]?.trim() ?? "";
    if (TABLE_RULE.test(line) || line.startsWith("|") || line.includes("|") && (table || TABLE_RULE.test(next))) {
      flush();
      table = true;
      continue;
    }
    table = false;
    const heading = /^#{1,6}\s+(.*?)\s*#*$/.exec(line);
    const marker = heading ? null : ITEM.exec(line);
    const body = heading ? heading[1] : marker ? line.slice(marker[0].length) : line;
    if (!heading && (body.startsWith(">") || (marker?.[1] ?? marker?.[2])?.startsWith("[ ]"))) {
      flush();
      dropping = true;
      continue;
    }
    if (dropping && !heading && !marker) continue;
    dropping = false;
    const item = marker !== null;
    const text = inline(body);
    if (!text) continue;
    const title = (heading !== null || /^(\*\*|__)[^*_]+\1:?$/.test(body)) && wordCount(text) <= 4 && !/[.!?]$/.test(text);
    if (title || (item || heading || !open) && text.endsWith(":") && wordCount(text) <= 6) {
      flush();
      out.push({ text, label: true });
    } else if (heading) {
      flush();
      out.push({ text, label: false });
    } else if (item) {
      flush();
      open = text;
    } else {
      open = open ? `${open} ${text}` : text;
    }
  }
  flush();
  return out;
}

function readable(sentence: string): string | undefined {
  const text = sentence.replace(/\(\s*\)|\[\s*\]/g, " ").replace(/\s+([.,;:!?])/g, "$1").replace(/\s+/g, " ").trim();
  return !sentence.includes(GAP) && /\p{L}{2}/u.test(text) ? text : undefined;
}

function clip(text: string, chars: number): string {
  if (text.length <= chars) return text;
  const head = text.slice(0, Math.max(1, chars - 1));
  const space = text[head.length] === " " ? head.length : head.lastIndexOf(" ");
  return (space > chars / 2 ? head.slice(0, space) : head).replace(/[\s.,;:!?([-]+$/, "") + "…";
}

function unshield(text: string): string {
  return text.replace(SHIELD_CODE, (_, code: string) => {
    const point = parseInt(code, 36);
    return point <= 0x10ffff ? String.fromCodePoint(point) : " ";
  });
}

function literal(text: string): string {
  return unshield(text.replaceAll(GAP, " "));
}

function sentences(raw: string, styled: boolean): string[] {
  const units: { text: string; skip: boolean }[] = [];
  let cue = "";
  for (const block of blocks(raw)) {
    if (block.label) {
      const label = /^[^\p{L}\p{N}]*(?:correction|retraction)s?$/iu.test(block.text) ? `${block.text}:` : block.text;
      cue = CUE.test(label) ? `${label} ` : "";
      units.push({ text: literal(block.text), skip: true });
      continue;
    }
    const whole = styled ? plainPunctuation(cue + block.text) : cue + block.text;
    cue = "";
    for (const sentence of whole.split(/(?<!\b(?:e\.g|i\.e|vs|cf)\.)(?<=[.!?…]["')\]]?)\s+(?=[^\p{Ll}\s])/u)) {
      const text = readable(unshield(sentence));
      units.push(text ? { text, skip: false } : { text: literal(sentence), skip: true });
    }
  }
  const hot = units.map(unit => sensitiveFeedText(unit.text));
  for (let size = 2; size <= 3; size++) {
    for (let start = 0; start + size <= units.length; start++) {
      const span = units.slice(start, start + size);
      if (hot.slice(start, start + size).includes(true) || !sensitiveFeedText(span.map(unit => unit.text).join("\n"))) continue;
      hot.fill(true, start, start + size);
    }
  }
  const all = units.filter((unit, index) => !unit.skip && !hot[index])
    .map(unit => /[.!?…:;]["')\]]*$/.test(unit.text) ? unit.text : `${unit.text}.`);
  if (!styled) return all;
  const list = all.filter(sentence => CUE.test(sentence) || !emptySentence(sentence));
  const stock = list.map(sentence => !CUE.test(sentence) && !LIMITED.test(sentence) && !CONCRETE.test(sentence) && !/[?"]/.test(sentence) && stockTells(sentence).some(name => name !== "additionally"));
  return stock.includes(false) ? list.filter((_, index) => !stock[index]) : list;
}

function fit(list: readonly string[], limits: FeedTextLimits): string[] {
  const kept: string[] = [];
  let length = 0;
  for (const piece of list) {
    if (kept.length === limits.sentences) break;
    const total = length + (kept.length ? 1 : 0) + piece.length;
    if (total > limits.chars) {
      if (!kept.length) kept.push(clip(piece, limits.chars));
      break;
    }
    kept.push(piece);
    length = total;
  }
  return kept;
}

function join(kept: readonly string[]): string | undefined {
  const text = kept.join(" ").replace(/[:;,]$/, ".");
  return /\p{L}{2}/u.test(text) && !sensitiveFeedText(text) ? text : undefined;
}

function correctedFrom(list: readonly string[]): number {
  for (let index = list.length - 1; index > 0; index--) if (CUE.test(list[index])) return index;
  return 0;
}

function skipsCorrection(list: readonly string[], picks: readonly number[]): boolean {
  return list.some((sentence, index) => index >= picks[0] && !picks.includes(index + 1) && CUE.test(sentence));
}

export function feedSentences(raw: string, styled = true): string[] {
  const all = sentences(raw, styled);
  const head = fit(all, WRITER_SOURCE);
  const from = correctedFrom(all);
  return from < head.length ? head : fit(all.slice(from), WRITER_SOURCE);
}

export function distill(raw: string, limits: FeedTextLimits): string | undefined {
  const all = sentences(raw, true);
  return join(fit(all.slice(correctedFrom(all)), limits));
}

function choose(variants: readonly string[] | undefined, key: string): string | undefined {
  return Array.isArray(variants) ? variants[hash(key) % variants.length] : undefined;
}

function neutral(state: string): string {
  return `Now: ${state.replace(/[^a-z0-9]+/gi, " ").trim().toLowerCase().slice(0, 40) || "unknown"}.`;
}

function resetLine(resetsAt?: string): string {
  const at = resetsAt ? new Date(resetsAt) : undefined;
  return at && !Number.isNaN(at.getTime()) ? ` Resets at ${at.toISOString().slice(11, 16)} UTC.` : "";
}

function toolLine(tool?: { tool: string; summary: string }): string | undefined {
  const summary = tool?.summary.replace(/\s+/g, " ").trim().replace(/[.;:,]+$/, "");
  if (!tool || !summary || sensitiveFeedText(summary)) return undefined;
  const label = tool.tool === "Bash" || tool.tool === "PowerShell" ? "Asked to run" : /Edit|Write/.test(tool.tool) ? "Asked to edit" : undefined;
  const text = clip(summary, 60);
  return label ? `${label}: ${text}${text.endsWith("…") ? "" : "."}` : undefined;
}

const RESULT = "Reported a result.";
const entryLine = (noun: string, receipt: boolean) => receipt ? `The host recorded ${noun}.` : `Recorded ${noun}.`;
const repairLine = (round: number) => `Repair round ${round}.`;

export function feedWorkStatus(body: string): string | undefined {
  const base = body.replace(/ Repair round \d+\.$/, "");
  return Object.entries(WORK).find(([, lines]) => lines.includes(base))?.[0] ?? /^Now: ([a-z0-9 ]+)\.$/.exec(base)?.[1];
}

export function feedStateLines(): string[] {
  return [
    ...[SESSION, WORK, WAIT].flatMap(table => Object.values(table).flat()), ...DECISION, RESULT, neutral(""), repairLine(1),
    ...[...Object.values(ENTRY), "an entry"].flatMap(noun => [entryLine(noun, true), entryLine(noun, false)]),
    resetLine("2026-01-01T14:30:00.000Z").trim(), toolLine({ tool: "Bash", summary: "npm test" }) ?? "", toolLine({ tool: "Edit", summary: "auth.ts" }) ?? "",
  ];
}

function stateText(voice: FeedVoice, key: string, draft: FeedPostDraft, bare: boolean): string {
  switch (draft.kind) {
    case "session": {
      const base = choose(SESSION[draft.state], key) ?? neutral(draft.state);
      if (draft.state === "provider-limit") return base + resetLine(draft.resetsAt);
      const tool = !bare && draft.state === "working" && (voice === "technical" || voice === "plain") ? toolLine(draft.tool) : undefined;
      return tool ? `${base} ${tool}` : base;
    }
    case "team": {
      const base = choose(WORK[draft.status], key) ?? neutral(draft.status);
      return draft.round > 0 && REPAIRABLE.has(draft.status) ? `${base} ${repairLine(draft.round)}` : base;
    }
    case "plan":
      return choose(WORK[draft.status], key) ?? neutral(draft.status);
    case "plan-result":
      return RESULT;
    case "entry":
      return entryLine(ENTRY[draft.entry] ?? "an entry", draft.receipt);
    case "wait": {
      const base = choose(WAIT[draft.reason], key) ?? neutral(draft.reason);
      return draft.reason === "provider-limit" ? base + resetLine(draft.resetsAt) : base;
    }
    case "decision":
      return choose(DECISION, key) ?? DECISION[0];
  }
}

function budgetOf(voice: FeedVoice, draft: FeedPostDraft): FeedTextLimits {
  return draft.kind === "entry" && draft.entry === "direction" ? BUDGETS.technical : BUDGETS[voice];
}

export function feedPostSource(voice: FeedVoice, draft: FeedPostDraft): { said: string; state: string; sentences: string[]; budget: number } | undefined {
  if (draft.kind !== "session" && draft.kind !== "plan-result" && draft.kind !== "entry" || !draft.said) return undefined;
  const state = draft.kind === "session" ? draft.state : draft.kind === "entry" ? draft.report ?? draft.entry : "result";
  const styled = draft.kind !== "entry" || !draft.receipt && draft.entry !== "direction";
  return { said: draft.said, state, sentences: feedSentences(draft.said, styled), budget: budgetOf(voice, draft).sentences };
}

export function writeFeedPost(voice: FeedVoice, key: string, draft: FeedPostDraft, options: FeedPostOptions = {}): { body: string; fromSaid: boolean } {
  const source = options.withhold ? undefined : feedPostSource(voice, draft);
  if (source) {
    const entry = draft.kind === "entry" ? draft.entry : undefined;
    const tag = entry && voice === "technical" && TAGGED.has(entry) ? ` #${entry}` : "";
    const limits = { sentences: source.budget, chars: budgetOf(voice, draft).chars - tag.length };
    const picks = feedPicks(options.picks, source.sentences.length, source.budget);
    const chosen = picks && fit(picks.map(pick => source.sentences[pick - 1]), limits);
    const kept = picks && chosen && !skipsCorrection(source.sentences, picks.slice(0, chosen.length)) ? [chosen] : [];
    for (const list of [...kept, fit(source.sentences.slice(correctedFrom(source.sentences)), limits)]) {
      const text = join(list);
      const body = `${text}${tag}`;
      if (text && body.length <= FEED_MAX_POST_LENGTH && !sensitiveFeedText(body)) return { body, fromSaid: true };
    }
  }
  const body = options.withhold ? undefined : stateText(voice, key, draft, false);
  return { body: body && body.length <= FEED_MAX_POST_LENGTH && !sensitiveFeedText(body) ? body : stateText(voice, key, draft, true), fromSaid: false };
}

export function composeFeedPost(voice: FeedVoice, key: string, draft: FeedPostDraft): string {
  return writeFeedPost(voice, key, draft).body;
}
