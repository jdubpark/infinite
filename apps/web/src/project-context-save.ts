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
