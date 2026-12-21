export type SharedContext = { version: number; text: string; updatedAt?: string; binding?: "review-required"; bindingId?: string };

export const REENROLLED_MESSAGE = "This project was re-enrolled. Your draft was not saved.";
export const BINDING_UNAVAILABLE_MESSAGE = "This host cannot confirm the repository binding. Update the host before editing shared context.";

export function canEditContext(context: SharedContext): context is SharedContext & { bindingId: string } {
  return typeof context.bindingId === "string" && context.bindingId.length > 0;
}

export function contextSaveBody(context: SharedContext & { bindingId: string }) {
  return { text: context.text, expectedVersion: context.version, expectedBindingId: context.bindingId };
}

export function contextSaveError(error: unknown): string {
  const { status, code, message } = (error ?? {}) as { status?: unknown; code?: unknown; message?: unknown };
  if (status === 409 && code === "context-binding-changed") return REENROLLED_MESSAGE;
  return error instanceof Error ? error.message : typeof message === "string" ? message : String(error);
}
