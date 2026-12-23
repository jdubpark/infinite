import { createHash } from "node:crypto";
import { oneShotPermissionOption, type Attention, type Prompt } from "@infinite/attention";

export function promptRevision(prompt: Prompt): string {
  return createHash("sha256").update(JSON.stringify([
    prompt.id, prompt.hash ?? null, prompt.source, prompt.kind, prompt.title, prompt.detail ?? null,
    prompt.options.map(option => [option.index, option.label, option.role]),
    prompt.acceptsText, prompt.multiSelect ?? false, prompt.destructive?.pattern ?? null, prompt.tool?.name ?? null,
    oneShotPermissionOption(prompt) !== undefined,
  ])).digest("hex");
}

export function withPromptRevision(attention: Attention): Attention {
  if (attention.state !== "needs-you" || !attention.prompt) return attention;
  return { ...attention, prompt: { ...attention.prompt, revision: promptRevision(attention.prompt) } };
}

export function staleRevision(request: { revision?: string }, prompt: Prompt | undefined): boolean {
  return request.revision !== undefined && (prompt === undefined || request.revision !== promptRevision(prompt));
}

export function sameRevision(live: Prompt | undefined, accepted: Prompt): boolean {
  return live !== undefined && live.id === accepted.id && promptRevision(live) === promptRevision(accepted);
}
