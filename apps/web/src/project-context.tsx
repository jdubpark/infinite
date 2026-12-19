import { useEffect, useState } from "react";
import { Check } from "lucide-react";
import { ApiError, useApi, type Me, type Session } from "./api";

export const REENROLLED_MESSAGE = "This project was re-enrolled. Your draft was not saved.";
export const HOST_UPDATE_REQUIRED = "Update the host before saving shared context.";

export type ProjectContextView = {
  version: number;
  text: string;
  updatedAt?: string;
  binding?: "review-required";
  bindingId?: string;
};

export const contextSaveBody = (context: ProjectContextView & { bindingId: string }) => ({
  text: context.text,
  expectedVersion: context.version,
  expectedBindingId: context.bindingId,
});

export const contextSaveError = (error: unknown): string =>
  error instanceof ApiError && error.status === 409 && error.code === "context-binding-changed"
    ? REENROLLED_MESSAGE
    : (error as Error).message;

export function ProjectContextEditor({
  session,
  me,
  connected,
}: {
  session: Session;
  me: Me;
  connected: boolean;
}) {
  const api = useApi();
  const [context, setContext] = useState<ProjectContextView | undefined>(undefined);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    setContext(undefined);
    api<ProjectContextView>(`/projects/${session.projectId}/context`)
      .then((loaded) => {
        if (active) setContext(loaded);
      })
      .catch(() => {
        if (active) setMessage("Could not load project context.");
      });
    return () => {
      active = false;
    };
  }, [session.projectId]);
  const bindingId = context?.bindingId;
  const unsupported = context !== undefined && !bindingId;
  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!context || !bindingId) return;
    setBusy(true);
    setMessage("");
    try {
      const next = await api<ProjectContextView>(
        `/projects/${session.projectId}/context`,
        contextSaveBody({ ...context, bindingId }),
        "PUT",
      );
      setContext(next);
      setMessage(
        "Saved for new sessions. Send changes explicitly to an existing session.",
      );
    } catch (e) {
      setMessage(contextSaveError(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="context-view">
      <h2>What this session started with</h2>
      <p className="quiet">
        Project context v{session.contextVersion}. Each provider retains its own
        native conversation.
      </p>
      <pre>{session.context || "No shared project context was supplied."}</pre>
      {session.initialPrompt && (
        <>
          <h3>First request</h3>
          <pre>{session.initialPrompt}</pre>
        </>
      )}
      <form onSubmit={save}>
        <label htmlFor="shared-context">
          Shared project context{" "}
          <span className="quiet">v{context?.version ?? 0}</span>
        </label>
        <p className="quiet">
          Context stays in this project unless the owner explicitly links another project.
          Saving does not rewrite running conversations.
        </p>
        {context?.binding === "review-required" && <p role="status">The saved context belongs to an unverified or changed codebase. Enter context for this project and save it before starting a session.</p>}
        {unsupported && <p role="status">{HOST_UPDATE_REQUIRED}</p>}
        <textarea
          id="shared-context"
          rows={8}
          value={context?.text ?? ""}
          disabled={me.role !== "owner" || busy || !context}
          onChange={(e) => context && setContext({ ...context, text: e.target.value })}
          maxLength={24000}
        />
        {me.role === "owner" && (
          <button className="primary" disabled={!connected || busy || !bindingId}>
            Save context
            <Check size={16} />
          </button>
        )}
        {message && <p role="status">{message}</p>}
      </form>
    </div>
  );
}
