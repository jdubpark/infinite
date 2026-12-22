export type ProjectContextRead = {
  version: number;
  text: string;
  updatedAt?: string;
  binding?: "review-required";
  bindingId?: string;
};

export function contextSaveBody(
  read: ProjectContextRead | undefined,
  text: string,
): { text: string; expectedVersion: number; expectedBindingId: string } | undefined {
  if (typeof read?.bindingId !== "string" || read.bindingId === "") return undefined;
  return { text, expectedVersion: read.version, expectedBindingId: read.bindingId };
}

export const SAVE_AGAIN = "The host was still checking this project's repository and saved nothing. Your edit is still here. Save it again.";

export async function refusedSaveMessage(
  error: unknown,
  body: { expectedVersion: number; expectedBindingId: string },
  reload: () => Promise<ProjectContextRead>,
): Promise<string> {
  const message = error instanceof Error ? error.message : "Could not save project context.";
  if ((error as { status?: unknown } | null | undefined)?.status !== 409) return message;
  try {
    const latest = await reload();
    return latest.version === body.expectedVersion && latest.bindingId === body.expectedBindingId ? SAVE_AGAIN : message;
  } catch {
    return message;
  }
}
