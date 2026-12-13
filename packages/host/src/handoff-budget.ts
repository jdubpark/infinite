import type { Provider } from "./types.js";
import type { ContextHandoffObjectiveHeader, ContextHandoffPacket, ThreadTurn } from "./wave-p1-types.js";

export const MAX_HANDOFF_TOKENS = 16_000;
export const MAX_HANDOFF_BYTES = 64_000;

const BYTES_PER_ESTIMATED_TOKEN = 4;
const FIRST_REQUEST_SUMMARY_BYTES = 512;
const TOKEN_RUN_RE = /[\p{L}]+|[\p{N}]+|[^\s\p{L}\p{N}]/gu;

export function countTokenRuns(text: string): number {
  let count = 0;
  TOKEN_RUN_RE.lastIndex = 0;
  while (TOKEN_RUN_RE.exec(text) !== null) count += 1;
  return count;
}

export function estimateHandoffTokens(text: string, byteLength = Buffer.byteLength(text, "utf8")): number {
  return Math.max(Math.ceil(byteLength / BYTES_PER_ESTIMATED_TOKEN), countTokenRuns(text));
}

export function cleanHandoffText(text: string): string {
  return text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

function renderObjectiveHeader(header: ContextHandoffObjectiveHeader): string {
  const sections = [
    "# Objective & Accepted Constraints",
    header.objective,
    `Accepted constraints\n${header.acceptedConstraints.map(constraint => `- ${constraint}`).join("\n") || "None recorded."}`,
  ];
  if (header.activeFiles !== undefined) {
    sections.push(`Active files\n${header.activeFiles.map(file => `- ${file}`).join("\n") || "None recorded."}`);
  }
  if (header.currentBranch !== undefined) {
    sections.push(`Current branch\n${header.currentBranch}`);
  }
  return cleanHandoffText(sections.join("\n\n"));
}

function summarizeRequest(text: string, bytes: number, maxRuns: number): string {
  if (Buffer.byteLength(text, "utf8") <= bytes && countTokenRuns(text) <= maxRuns) return text;
  const ellipsis = "…";
  const ellipsisBytes = Buffer.byteLength(ellipsis, "utf8");
  if (bytes < ellipsisBytes || maxRuns < 1) throw new RangeError("The handoff cannot fit a first request summary.");
  let remaining = bytes - ellipsisBytes;
  let end = 0;
  for (const character of text) {
    remaining -= Buffer.byteLength(character, "utf8");
    if (remaining < 0) break;
    end += character.length;
  }
  let candidate = text.slice(0, end).trimEnd();
  if (!candidate) throw new RangeError("The handoff cannot fit a first request summary.");
  if (countTokenRuns(candidate) + 1 > maxRuns) {
    const chars = [...candidate];
    let lo = 1;
    let hi = chars.length;
    let best = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const slice = chars.slice(0, mid).join("").trimEnd();
      if (slice.length > 0 && countTokenRuns(slice) + 1 <= maxRuns) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (best === 0) throw new RangeError("The handoff cannot fit a first request summary.");
    candidate = chars.slice(0, best).join("").trimEnd();
  }
  return `${candidate}${ellipsis}`;
}

export function budgetHandoff(input: {
  threadId: string;
  objectiveHeader: ContextHandoffObjectiveHeader;
  turns: readonly ThreadTurn[];
  mode: ContextHandoffPacket["mode"];
  toProvider: Provider;
  continuationId?: string;
  lastTurnIndex?: number;
  maxCharacters?: number;
}): Pick<ContextHandoffPacket,
  "renderedText" | "historyEndpointPath" | "includedTurnIndices" | "omittedTurnCount"
  | "omittedTurnRange" | "estimatedTokens" | "byteLength"
> {
  const isDelta = input.mode === "delta-since-native";
  if (isDelta && input.lastTurnIndex === undefined) {
    throw new RangeError("A delta handoff requires the last native turn index.");
  }
  const lastTurnIndex = input.lastTurnIndex ?? -1;
  const historyEndpointPath = `/api/threads/${encodeURIComponent(input.threadId)}/history`;
  const header = renderObjectiveHeader(input.objectiveHeader);
  const preamble = isDelta
    ? `${header}\n\n## Delta since native resume\nMessages after native turn ${lastTurnIndex} from other providers or continuations.`
    : header;
  const maxBytes = Math.min(MAX_HANDOFF_BYTES, MAX_HANDOFF_TOKENS * BYTES_PER_ESTIMATED_TOKEN);
  let remaining = maxBytes - Buffer.byteLength(preamble, "utf8");
  let remainingRuns = MAX_HANDOFF_TOKENS - countTokenRuns(preamble);
  let characters = (input.maxCharacters ?? maxBytes) - preamble.length;
  if (remaining < 0 || remainingRuns < 0 || characters < 0) {
    throw new RangeError("The handoff objective header exceeds the handoff budget.");
  }

  const turns = input.turns.filter(turn => turn.role !== "system" && (!isDelta || (
    turn.turnIndex > lastTurnIndex && (turn.provider !== input.toProvider || turn.continuationId !== input.continuationId)
  )));
  const messages: { text: string; bytes: number; runs: number }[] = [];
  let omittedTurnCount = turns.length;
  while (omittedTurnCount > 0) {
    const turn = turns[omittedTurnCount - 1]!;
    const interrupted = turn.interrupted ? ", interrupted" : "";
    const text = `\n\n${turn.role} (turn ${turn.turnIndex}, ${turn.provider}${interrupted})\n${cleanHandoffText(turn.text)}`;
    const bytes = Buffer.byteLength(text, "utf8");
    const runs = countTokenRuns(text);
    if (bytes > remaining || runs > remainingRuns || text.length > characters) break;
    messages.push({ text, bytes, runs });
    remaining -= bytes;
    remainingRuns -= runs;
    characters -= text.length;
    omittedTurnCount--;
  }

  let omittedHistory = "";
  let omittedTurnRange: ContextHandoffPacket["omittedTurnRange"];
  if (omittedTurnCount > 0) {
    const fromTurnIndex = turns[0]!.turnIndex;
    const renderHistoryNotice = (count: number) =>
      `\n\n## Omitted history\nOmitted ${count} ${count === 1 ? "message" : "messages"} across turns ${fromTurnIndex} to ${turns[count - 1]!.turnIndex}.`
      + `\nCall the MCP tool read_thread_history with threadId ${JSON.stringify(input.threadId)} or request GET ${historyEndpointPath}.`;
    const firstRequest = cleanHandoffText(turns.find(turn => turn.role === "user")?.text ?? "").trim().replace(/\s+/gu, " ");
    const summaryLabel = firstRequest
      ? `\n${isDelta ? "First intervening user request summary" : "First user request summary"}\n`
      : "";
    const summary = firstRequest ? summarizeRequest(firstRequest, FIRST_REQUEST_SUMMARY_BYTES, MAX_HANDOFF_TOKENS) : "";

    let historyNotice = renderHistoryNotice(omittedTurnCount);
    const summaryBytes = Buffer.byteLength(summaryLabel + summary, "utf8");
    const summaryRuns = countTokenRuns(summaryLabel + summary);
    while (messages.length > 0 && (
      Buffer.byteLength(historyNotice, "utf8") + summaryBytes > remaining
      || countTokenRuns(historyNotice) + summaryRuns > remainingRuns
      || historyNotice.length + summaryLabel.length + summary.length > characters
    )) {
      const removed = messages.pop()!;
      remaining += removed.bytes;
      remainingRuns += removed.runs;
      characters += removed.text.length;
      omittedTurnCount++;
      historyNotice = renderHistoryNotice(omittedTurnCount);
    }

    const noticeAndLabel = historyNotice + summaryLabel;
    const availableSummaryBytes = Math.min(
      remaining - Buffer.byteLength(noticeAndLabel, "utf8"),
      characters - noticeAndLabel.length,
    );
    const availableSummaryRuns = remainingRuns - countTokenRuns(noticeAndLabel);
    if (availableSummaryBytes < 0 || availableSummaryRuns < 0) {
      throw new RangeError("The handoff cannot fit the omitted history notice.");
    }
    omittedHistory = noticeAndLabel + (firstRequest
      ? summarizeRequest(firstRequest, Math.min(availableSummaryBytes, FIRST_REQUEST_SUMMARY_BYTES), availableSummaryRuns)
      : "");
    omittedTurnRange = { fromTurnIndex, toTurnIndex: turns[omittedTurnCount - 1]!.turnIndex };
  }

  const renderedText = preamble + omittedHistory + messages.reverse().map(item => item.text).join("");
  const byteLength = Buffer.byteLength(renderedText, "utf8");
  return {
    renderedText,
    historyEndpointPath,
    includedTurnIndices: turns.slice(omittedTurnCount).map(turn => turn.turnIndex),
    omittedTurnCount,
    ...(omittedTurnRange === undefined ? {} : { omittedTurnRange }),
    estimatedTokens: estimateHandoffTokens(renderedText, byteLength),
    byteLength,
  };
}
