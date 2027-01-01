export const CONTEXT_LIMIT = 24000;

export type ProjectContext = { version: number; text: string; binding?: "review-required"; bindingId?: string; updatedAt?: string };

export type Refusal = { status?: number; code?: string; message: string };

export type ContextEditor = {
  base: ProjectContext;
  draft: string;
  saving: boolean;
  invalidated?: boolean;
  conflict?: ProjectContext | "loading";
  error?: string;
};

export const SAVED_MESSAGE = "Saved for new sessions. Send changes explicitly to an existing session.";
export const LOAD_FAILED = "Could not load project context.";
export const NO_STARTING_CONTEXT = "No shared project context was supplied.";

export function startingContext(context: string | undefined) {
  return context?.trim() ? context : NO_STARTING_CONTEXT;
}

export function unverified(context: ProjectContext | null) {
  return context?.binding === "review-required" && !context.bindingId;
}

export function reviewNotice(context: ProjectContext) {
  return unverified(context)
    ? "The host cannot verify the repository of this project, so its saved text stays hidden and new sessions cannot start."
    : "The saved text was written for another repository or an earlier setup of this project, so it stays hidden, and new sessions start only after you save new or empty text in its place.";
}

export function openEditor(base: ProjectContext): ContextEditor {
  return { base, draft: base.text, saving: false, invalidated: unverified(base) };
}

export function edit(state: ContextEditor, text: string): ContextEditor {
  if (state.invalidated || state.saving) return state;
  return { ...state, draft: text.slice(0, CONTEXT_LIMIT), error: undefined };
}

export function isDirty(state: ContextEditor) {
  return state.draft !== state.base.text;
}

export function canSave(state: ContextEditor, online: boolean) {
  return online && !state.invalidated && !state.saving && state.conflict === undefined && (isDirty(state) || state.base.binding === "review-required");
}

export function beginSave(state: ContextEditor): { state: ContextEditor; body: { text: string; expectedVersion: number; expectedBindingId?: string } } {
  const { version, bindingId } = state.base;
  return { state: { ...state, saving: true, error: undefined }, body: { text: state.draft, expectedVersion: version, ...(bindingId ? { expectedBindingId: bindingId } : {}) } };
}

export function saveRefused(state: ContextEditor, refusal: Refusal): ContextEditor {
  if (refusal.status === 409) return { ...state, saving: false, conflict: "loading", error: undefined };
  return { ...state, saving: false, error: refusalMessage(refusal) };
}

export function refusalMessage(refusal: Refusal) {
  if (refusal.code === "remote-endpoint-denied") return "This host does not allow editing context over remote access.";
  return refusal.message || "Could not save project context.";
}

function bindingRequiresReview(state: ContextEditor, latest: ProjectContext) {
  return state.invalidated || latest.bindingId !== state.base.bindingId || (latest.binding !== undefined && latest.binding !== state.base.binding);
}

export function conflictLoaded(state: ContextEditor, latest: ProjectContext): ContextEditor {
  if (latest.binding === "review-required" || bindingRequiresReview(state, latest)) {
    return { ...state, saving: false, invalidated: true, conflict: undefined, error: undefined };
  }
  return { ...state, saving: false, conflict: latest };
}

export function checkBeforeSave(state: ContextEditor, latest: ProjectContext): ContextEditor {
  if (latest.version !== state.base.version || bindingRequiresReview(state, latest)) {
    return conflictLoaded(state, latest);
  }
  return state;
}

export function conflictUnavailable(state: ContextEditor, message: string): ContextEditor {
  return { ...state, conflict: undefined, error: `Another device saved a newer version, and it could not be loaded. ${message}` };
}

export function takeLatest(state: ContextEditor): ContextEditor {
  if (!state.conflict || state.conflict === "loading") return state;
  return { base: state.conflict, draft: state.conflict.text, saving: false };
}

export function keepMine(state: ContextEditor): ContextEditor {
  if (!state.conflict || state.conflict === "loading") return state;
  return { base: state.conflict, draft: state.draft, saving: false };
}

export function conflictMessage(conflict: ContextEditor["conflict"]) {
  if (!conflict) return undefined;
  if (conflict === "loading") return "Another device changed this context before you saved. Loading the newer version…";
  return `Another device saved version ${conflict.version} before you saved. Your edit is still here. Load the newer text, or save yours in its place.`;
}

export function remaining(state: ContextEditor) {
  return CONTEXT_LIMIT - state.draft.length;
}
