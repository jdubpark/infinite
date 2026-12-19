import { createRoot } from "react-dom/client";
import "../apps/web/src/style.css";
import { ApiContext, ApiError, type Api, type Me, type Session } from "../apps/web/src/api";
import { REENROLLED_MESSAGE, ProjectContextEditor } from "../apps/web/src/project-context";

const scenario = new URLSearchParams(window.location.search).get("scenario") ?? "ok";
const requests: { path: string; body?: unknown; method?: string }[] = [];
Object.assign(window, { __contextTest: { requests } });

const me = { role: "owner" } as Me;
const session = { projectId: "proj", contextVersion: 3, context: "A notes" } as Session;
const STALE = "Context changed on another device. Reload before saving.";
let version = 3;

const host = (async (path: string, body?: { text: string }, method?: string) => {
  requests.push({ path, body, method });
  if (method === "PUT") {
    if (scenario === "reenrolled") throw new ApiError(REENROLLED_MESSAGE, 409, "context-binding-changed");
    if (scenario === "stale") throw new ApiError(STALE, 409, STALE);
    version += 1;
    return { version, text: body!.text, updatedAt: "2026-01-01T00:00:00.000Z", bindingId: "binding-a" };
  }
  if (scenario === "pending") return new Promise(() => undefined);
  if (scenario === "old-host") return { version: 3, text: "A notes" };
  return { version: 3, text: "A notes", bindingId: "binding-a" };
}) as unknown as Api;

createRoot(document.getElementById("root")!).render(
  <ApiContext.Provider value={host}>
    <ProjectContextEditor session={session} me={me} connected />
  </ApiContext.Provider>,
);
