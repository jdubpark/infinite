import type { Prompt } from "@infinite/attention";

export const SUMMARY_LINES = 3;
const SUMMARY_CHARS = 140;
const WRAP_CHARS = 30;
const rule = /^[\s\u2500-\u257f]+$/;

export type PromptSummary = { headline: string; body: string; long: boolean };

export function promptSummary(prompt: Pick<Prompt, "title" | "detail" | "commandPanel">): PromptSummary {
  const lines = (prompt.detail ?? "").split("\n").map(line => line.trimEnd()).filter(line => line !== "");
  const kept = lines.filter(line => !rule.test(line));
  const panel = prompt.commandPanel === "claude-bash" && kept[0] === "Bash command" && kept.length > 2;
  const shown = panel ? kept.slice(2) : kept;
  const first = shown.slice(0, SUMMARY_LINES).join("\n");
  const clipped = first.length > SUMMARY_CHARS;
  const body = clipped ? `${first.slice(0, SUMMARY_CHARS).trimEnd()}…` : first;
  const rows = body.split("\n").reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / WRAP_CHARS)), 0);
  return {
    headline: panel ? kept[1] : prompt.title,
    body,
    long: clipped || shown.length > SUMMARY_LINES || kept.length < lines.length || rows > SUMMARY_LINES,
  };
}
