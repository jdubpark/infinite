import { createHash } from "node:crypto";
import type { Attention, Prompt } from "@infinite/attention";

export function promptRevision(prompt: Prompt): string {
  return createHash("sha256").update(JSON.stringify([
    prompt.id, prompt.hash ?? null, prompt.source, prompt.kind, prompt.title, prompt.detail ?? null,
    prompt.options.map(option => [option.index, option.label, option.role]),
    prompt.acceptsText, prompt.multiSelect ?? false, prompt.destructive?.pattern ?? null, prompt.tool?.name ?? null,
  ])).digest("hex");
}

export function withPromptRevision(attention: Attention): Attention {
  if (attention.state !== "needs-you" || !attention.prompt) return attention;
  return { ...attention, prompt: { ...attention.prompt, revision: promptRevision(attention.prompt) } };
}

export function staleRevision(request: { revision?: string }, prompt: Prompt): boolean {
  return request.revision !== undefined && request.revision !== promptRevision(prompt);
}
