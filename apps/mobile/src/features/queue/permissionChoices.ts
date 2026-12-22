import { terminalOnlyPrompt, type Prompt } from "@infinite/attention";
import { destructivePattern } from "./model";

type Option = Prompt["options"][number];
const standingWords = /\balways\b|don['’]?t ask again|\b(for|during) (this|the) session\b/i;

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

export function samePrompt(expected: Prompt, live: Prompt | undefined) {
  return live !== undefined && live.id === expected.id && live.hash === expected.hash && live.kind === expected.kind &&
    live.title === expected.title && live.detail === expected.detail && live.source === expected.source &&
    live.options.length === expected.options.length &&
    live.options.every(({ index, role, label }, i) => expected.options[i].index === index &&
      expected.options[i].role === role && expected.options[i].label === label);
}

export type AnswerConfirmation = { title: string; message: string; action: string };

function approvesMore(prompt: Prompt, option: Option) {
  return option.role === "accept" && option.label !== "Yes" && prompt.options.some(other => other !== option && other.role === "accept");
}

export function answerConfirmation(prompt: Prompt, index: number | undefined, text?: string): AnswerConfirmation | undefined {
  const option = prompt.options.find(item => item.index === index);
  const destructive = destructivePattern(prompt)?.replace(/-/g, " ");
  const risk = destructive ? `\nDestructive: ${destructive}` : "";
  if (!option) return text !== undefined && destructive
    ? { title: "Send this reply to a destructive request?", message: `${text}${risk}`, action: "Send" } : undefined;
  if (option.role.startsWith("reject")) return undefined;
  if (option.role === "accept-always" || standingWords.test(option.label))
    return { title: "Allow without asking again?", message: `${option.label}${risk}`, action: "Allow" };
  if (approvesMore(prompt, option)) return { title: "Approve with this option?", message: `${option.label}${risk}`, action: "Approve" };
  if (!destructive) return undefined;
  return option.role === "accept" ? { title: "Approve a destructive command?", message: destructive, action: "Approve" }
    : { title: "Send this answer to a destructive request?", message: `${option.label}${risk}`, action: "Send" };
}
