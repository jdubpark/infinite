import type { Provider } from "./types.js";
import type { ContextHandoffObjectiveHeader, ContextHandoffPacket, ThreadTurn } from "./wave-p1-types.js";

export const MAX_HANDOFF_TOKENS = 16_000;
export const MAX_HANDOFF_BYTES = 64_000;

const BYTES_PER_ESTIMATED_TOKEN = 4;
const FIRST_REQUEST_SUMMARY_BYTES = 512;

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

function summarizeRequest(text: string, bytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= bytes) return text;
  const ellipsis = "…";
  let remaining = bytes - Buffer.byteLength(ellipsis, "utf8");
  let end = 0;
  for (const character of text) {
    remaining -= Buffer.byteLength(character, "utf8");
    if (remaining < 0) break;
    end += character.length;
  }
  if (end === 0) throw new RangeError("The handoff cannot fit a first request summary.");
  return `${text.slice(0, end).trimEnd()}${ellipsis}`;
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
  let characters = (input.maxCharacters ?? maxBytes) - preamble.length;
  if (remaining < 0 || characters < 0) throw new RangeError("The handoff objective header exceeds the handoff budget.");

  const turns = input.turns.filter(turn => turn.role !== "system" && (!isDelta || (
    turn.turnIndex > lastTurnIndex && (turn.provider !== input.toProvider || turn.continuationId !== input.continuationId)
  )));
  const messages: string[] = [];
  let omittedTurnCount = turns.length;
  while (omittedTurnCount > 0) {
    const turn = turns[omittedTurnCount - 1]!;
    const interrupted = turn.interrupted ? ", interrupted" : "";
    const message = `\n\n${turn.role} (turn ${turn.turnIndex}, ${turn.provider}${interrupted})\n${cleanHandoffText(turn.text)}`;
    const bytes = Buffer.byteLength(message, "utf8");
    if (bytes > remaining || message.length > characters) break;
    messages.push(message);
    remaining -= bytes;
    characters -= message.length;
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
    const summary = firstRequest ? summarizeRequest(firstRequest, FIRST_REQUEST_SUMMARY_BYTES) : "";

    let historyNotice = renderHistoryNotice(omittedTurnCount);
    const summaryBytes = Buffer.byteLength(summaryLabel + summary, "utf8");
    while (messages.length > 0 && (Buffer.byteLength(historyNotice, "utf8") + summaryBytes > remaining ||
        historyNotice.length + summaryLabel.length + summary.length > characters)) {
      const removed = messages.pop()!;
      remaining += Buffer.byteLength(removed, "utf8");
      characters += removed.length;
      omittedTurnCount++;
      historyNotice = renderHistoryNotice(omittedTurnCount);
    }

    const availableSummaryBytes = Math.min(remaining - Buffer.byteLength(historyNotice + summaryLabel, "utf8"),
      characters - historyNotice.length - summaryLabel.length);
    if (availableSummaryBytes < 0) throw new RangeError("The handoff cannot fit the omitted history notice.");
    omittedHistory = historyNotice + summaryLabel + (firstRequest
      ? summarizeRequest(firstRequest, Math.min(availableSummaryBytes, FIRST_REQUEST_SUMMARY_BYTES))
      : "");
    omittedTurnRange = { fromTurnIndex, toTurnIndex: turns[omittedTurnCount - 1]!.turnIndex };
  }

  const renderedText = preamble + omittedHistory + messages.reverse().join("");
  const byteLength = Buffer.byteLength(renderedText, "utf8");
  return {
    renderedText,
    historyEndpointPath,
    includedTurnIndices: turns.slice(omittedTurnCount).map(turn => turn.turnIndex),
    omittedTurnCount,
    ...(omittedTurnRange === undefined ? {} : { omittedTurnRange }),
    estimatedTokens: Math.ceil(byteLength / BYTES_PER_ESTIMATED_TOKEN),
    byteLength,
  };
}
