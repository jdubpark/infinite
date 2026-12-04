import { realpathSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const conversationId = z.uuid();
export const antigravityHook = z.object({
  hookEventName: z.enum(["SessionStart", "PreInvocation", "Stop"]),
  conversationId,
  cwd: z.string().min(1).max(4096),
  error: z.string().transform(value => value.slice(0, 4096)).optional(),
  fullyIdle: z.boolean().optional(),
  terminationReason: z.string().optional(),
});

export function antigravityTranscriptFile(reference: string, home?: string): string | undefined {
  if (!home || !reference.startsWith("antigravity:")) return undefined;
  const id = conversationId.safeParse(reference.slice("antigravity:".length));
  if (!id.success) return undefined;
  try {
    const file = join(realpathSync(home), ".gemini", "antigravity-cli", "brain", id.data, ".system_generated", "logs", "transcript.jsonl");
    return realpathSync(file) === file ? file : undefined;
  } catch {
    return undefined;
  }
}
