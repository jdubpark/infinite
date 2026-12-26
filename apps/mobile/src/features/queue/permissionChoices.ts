import { terminalOnlyPrompt, type Prompt } from "@infinite/attention";
import { destructivePattern } from "./model";

const oneTimeLabel = /^Yes(, proceed)?( \(\w\))?$/i;

export function permissionChoices(prompt: Prompt): { approve: number; reject: number } | undefined {
  if (prompt.kind !== "permission" || terminalOnlyPrompt(prompt)) return undefined;

  const options = prompt.options;
  if (options.some(option => !Number.isSafeInteger(option.index) || option.index < 0) ||
      new Set(options.map(option => option.index)).size !== options.length) return undefined;

  const approve = options.filter(option => option.role === "accept" && option.label === "Yes");
  const reject = options.filter(option => option.role === "reject" && option.label === "No");
  if (approve.length !== 1 || reject.length !== 1) return undefined;

  return { approve: approve[0].index, reject: reject[0].index };
}

export function promptKey(prompt: Prompt) {
  return JSON.stringify([prompt.id, prompt.hash, prompt.revision, prompt.kind, prompt.title, prompt.detail, prompt.source, prompt.destructive?.pattern,
    prompt.acceptsText, Boolean(prompt.multiSelect), prompt.tool?.name,
    prompt.options.map(({ index, role, label }) => [index, role, label])]);
}

export function samePrompt(expected: Prompt, live: Prompt | undefined) {
  return live !== undefined && promptKey(live) === promptKey(expected);
}

export type AnswerConfirmation = { title: string; message: string; action: string };

export function answerConfirmation(prompt: Prompt, index: number | undefined, text?: string): AnswerConfirmation | undefined {
  const option = prompt.options.find(item => item.index === index);
  const destructive = destructivePattern(prompt)?.replace(/-/g, " ");
  const risk = destructive ? `\nDestructive: ${destructive}` : "";
  if (!option) {
    const answers = text !== undefined && !prompt.options.some(item => item.role === "reject-with-feedback");
    return answers && destructive ? { title: "Send this reply to a destructive request?", message: `${text}${risk}`, action: "Send" } : undefined;
  }
  if (option.role.startsWith("reject")) return undefined;
  if (option.role === "accept-always") return { title: "Allow without asking again?", message: `${option.label}${risk}`, action: "Allow" };
  if (option.role === "accept" && !oneTimeLabel.test(option.label.trim()))
    return { title: "Send this approval?", message: `${option.label}${risk}`, action: "Approve" };
  if (!destructive) return undefined;
  return option.role === "accept" ? { title: "Approve a destructive command?", message: destructive, action: "Approve" }
    : { title: "Send this answer to a destructive request?", message: `${option.label}${risk}`, action: "Send" };
}
