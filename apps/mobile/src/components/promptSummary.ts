import type { Prompt } from "@infinite/attention";

export const SUMMARY_LINES = 3;
const SUMMARY_CHARS = 140;
const rule = /^[\s\u2500-\u257f]+$/;

export type PromptSummary = { headline: string; body: string; long: boolean };

export function promptSummary(prompt: Pick<Prompt, "title" | "detail" | "commandPanel">): PromptSummary {
  const raw = (prompt.detail ?? "").split("\n");
  const panel = prompt.commandPanel === "claude-bash" && raw[0] === "Bash command" && raw[2] === "" && raw[1].trim() !== "" &&
    raw.slice(3).some(line => line.trim() !== "");
  const dropsBlank = !panel && /\S\s*\n[^\S\n]*\n\s*\S/.test(raw.join("\n"));
  const lines = panel ? raw.slice(3) : raw.filter(line => line.trim() !== "");
  const kept = (panel ? lines : lines.filter(line => !rule.test(line))).map(line => line.trimEnd());
  const head = kept.slice(0, SUMMARY_LINES).join("\n");
  const first = kept.length > SUMMARY_LINES ? head.trimEnd() : head;
  const clipped = first.length > SUMMARY_CHARS;
  return {
    headline: panel ? raw[1].trim() : prompt.title,
    body: clipped ? `${first.slice(0, SUMMARY_CHARS).trimEnd()}…` : first,
    long: clipped || dropsBlank || kept.length > SUMMARY_LINES || kept.length < lines.length || lines.some(line => line !== line.trimEnd()),
  };
}
