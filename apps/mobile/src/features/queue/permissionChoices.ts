import { hasTruncatedEvidence, matchDestructive, terminalOnlyPrompt, type Prompt } from "@infinite/attention";

const persistentChoice = /^Yes, and don['’]t ask again for(?::\s+|\s+)\S.*$/;

export function permissionChoices(prompt: Prompt): { approve: number; reject: number } | undefined {
  if (prompt.kind !== "permission" || !prompt.pinned || terminalOnlyPrompt(prompt) || prompt.destructive || prompt.acceptsText ||
      !prompt.detail?.trim() || hasTruncatedEvidence(prompt.detail) || matchDestructive(prompt.detail) ||
      /(?:…|\.\.\.)(?:\s*\+?\d+\s+lines?\b|\s*$)/im.test(prompt.detail) ||
      (prompt.source !== "screen" && prompt.source !== "hook") ||
      prompt.commandPanel !== "claude-bash" || prompt.title !== "Do you want to proceed?") return undefined;

  const options = prompt.options;
  if (options.length < 2 || options.length > 3 ||
      options.some(option => !Number.isSafeInteger(option.index) || option.index < 0 || matchDestructive(option.label)) ||
      new Set(options.map(option => option.index)).size !== options.length) return undefined;

  const approve = options.filter(option => option.role === "accept" && option.label === "Yes");
  const reject = options.filter(option => option.role === "reject" && option.label === "No");
  if (approve.length !== 1 || reject.length !== 1) return undefined;

  const alternatives = options.filter(option => option !== approve[0] && option !== reject[0]);
  if (!alternatives.every(option => option.role === "accept-always" && persistentChoice.test(option.label))) return undefined;

  return { approve: approve[0].index, reject: reject[0].index };
}

export function samePermission(expected: Prompt, live: Prompt | undefined) {
  return live !== undefined && permissionChoices(live) !== undefined && live.id === expected.id &&
    live.hash === expected.hash && live.title === expected.title && live.detail === expected.detail &&
    live.source === expected.source && live.options.length === expected.options.length &&
    live.options.every(({ index, role, label }, i) => expected.options[i].index === index &&
      expected.options[i].role === role && expected.options[i].label === label);
}
