import type { CreateSession } from "./manager.js";
import { validateNativeCodexArgs } from "./native-codex.js";
import { validateNativeOpenCodeArgs } from "./native-opencode.js";
import { ContentError } from "./session-content.js";

export function localUiSettings(request: Pick<CreateSession, "provider" | "workspace" | "localUi" | "nativeArgs" | "prompt">) {
  const { provider, workspace, localUi, nativeArgs } = request;
  const prompt = nativeArgs === undefined ? request.prompt : "";
  try {
    if (workspace && (provider !== "codex" || !localUi)) throw new Error("Laptop execution requires the Codex native interface");
    if (!localUi) return undefined;
    if (provider === "opencode") return validateNativeOpenCodeArgs(nativeArgs ?? [], prompt);
    if (provider !== "codex") throw new Error("Local native UI is available for Codex and OpenCode");
    validateNativeCodexArgs(nativeArgs ?? [], prompt, Boolean(workspace));
    return undefined;
  } catch (error) {
    throw new ContentError((error as Error).message, 400);
  }
}
