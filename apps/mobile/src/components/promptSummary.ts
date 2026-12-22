import type { Prompt } from "@infinite/attention";

export const SUMMARY_LINES = 3;
const SUMMARY_CHARS = 140;
const rule = /^[\s\u2500-\u257f]+$/;

export type PromptSummary = { headline: string; body: string; long: boolean };

export function promptSummary(prompt: Pick<Prompt, "title" | "detail" | "commandPanel">): PromptSummary {
  const lines = (prompt.detail ?? "").split("\n").filter(line => line.trim() !== "");
  const kept = lines.filter(line => !rule.test(line)).map(line => line.trimEnd());
  const panel = prompt.commandPanel === "claude-bash" && kept[0] === "Bash command" && kept.length > 2;
  const shown = panel ? kept.slice(2) : kept;
  const first = shown.slice(0, SUMMARY_LINES).join("\n");
  const clipped = first.length > SUMMARY_CHARS;
  return {
    headline: panel ? kept[1] : prompt.title,
    body: clipped ? `${first.slice(0, SUMMARY_CHARS).trimEnd()}…` : first,
    long: clipped || shown.length > SUMMARY_LINES || kept.length < lines.length || lines.some(line => line !== line.trimEnd()),
  };
}
