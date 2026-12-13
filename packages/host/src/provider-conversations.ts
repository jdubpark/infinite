import { isLaunchModel, nativeResumeArgs } from "./context-continuation.js";
import type { ResolvedProviderLaunch } from "./provider-accounts.js";
import { ContentError } from "./session-content.js";
import type { Provider, Session } from "./types.js";
import {
  EFFORT_LEVELS, type Thread, type ThreadNativeBinding, type ThreadSelection, type ThreadSwitchResponse,
} from "./wave-p1-types.js";

export function nativeBindingKey(provider: Provider, continuationId: string): string {
  return `${provider}:${continuationId}`;
}

export function sessionSelection(session: Session): ThreadSelection {
  const profile = session.teamModelProfile;
  return {
    provider: session.provider,
    accountId: session.accountId ?? profile?.accountId,
    providerInstanceId: session.providerInstanceId ?? profile?.providerInstanceId,
    continuationId: session.continuationId,
    quotaPoolId: session.quotaPoolId ?? profile?.quotaPoolId,
    accountBindingVersion: session.accountBindingVersion,
    model: session.model ?? profile?.model,
    effort: session.effort,
    executionLocation: session.executionLocation,
    spriteName: session.spriteName,
  };
}

export function launchSelection(target: ResolvedProviderLaunch, options: Pick<ThreadSelection, "model" | "effort" | "executionLocation" | "spriteName">): ThreadSelection {
  if (options.model && target.instance.models?.length && !target.instance.models.includes(options.model)) {
    throw new ContentError("The selected instance does not support this model.", 400);
  }
  return {
    provider: target.provider,
    accountId: target.accountId,
    providerInstanceId: target.providerInstanceId,
    quotaPoolId: target.quotaPoolId,
    continuationId: target.continuationId,
    accountBindingVersion: target.bindingVersion,
    model: options.model,
    effort: options.effort,
    executionLocation: options.executionLocation,
    spriteName: options.spriteName,
  };
}

export function launchedSelection(
  target: ThreadSelection, session: Pick<Session, "model" | "effort" | "executionLocation" | "spriteName">,
): ThreadSelection {
  const executionLocation = session.executionLocation ?? target.executionLocation;
  const selection = {
    ...target, executionLocation, model: session.model ?? target.model, effort: session.effort ?? target.effort,
  };
  if (session.spriteName) selection.spriteName = session.spriteName;
  else if (executionLocation !== "sprite") delete selection.spriteName;
  return selection;
}

export function recordNativeBinding(thread: Thread, native: NonNullable<Session["resumeNativeSession"]>, at: string) {
  const { provider, continuationId } = thread.currentSelection;
  if (!continuationId || !nativeResumeArgs(provider, native.id)) return;
  const key = nativeBindingKey(provider, continuationId);
  const lastTurnIndex = thread.turns.at(-1)?.turnIndex ?? 0;
  const previous = thread.nativeBindings[key];
  if (previous?.sessionId === thread.activeSessionId && previous.nativeSessionId === native.id &&
      previous.source === native.source && previous.lastTurnIndex === lastTurnIndex) return previous;
  return thread.nativeBindings[key] = {
    provider, continuationId, nativeSessionId: native.id, source: native.source,
    sessionId: thread.activeSessionId, lastTurnIndex, updatedAt: at,
  };
}

export interface ConversationPlan {
  resumedMode: ThreadSwitchResponse["resumedMode"];
  binding?: ThreadNativeBinding;
  resumeNativeSession?: Session["resumeNativeSession"];
  nativeArgs: string[];
}

export function planProviderConversation(
  thread: Thread, target: Pick<ResolvedProviderLaunch, "provider" | "continuationId">,
): ConversationPlan {
  const binding = thread.nativeBindings[nativeBindingKey(target.provider, target.continuationId)];
  const latest = thread.turns.at(-1)?.turnIndex ?? 0;
  const args = binding && nativeResumeArgs(target.provider, binding.nativeSessionId);
  if (!args || binding.provider !== target.provider || binding.continuationId !== target.continuationId ||
      binding.lastTurnIndex > latest || !thread.sessionIds.includes(binding.sessionId)) {
    return { resumedMode: "context-handoff", nativeArgs: [] };
  }
  return {
    resumedMode: binding.lastTurnIndex === latest ? "native" : "delta-handoff",
    binding, nativeArgs: args, resumeNativeSession: { id: binding.nativeSessionId, source: binding.source },
  };
}

export function nativeArgsForSelection(
  { provider, model, effort }: Pick<ThreadSelection, "provider" | "model" | "effort">,
  existing: readonly string[] = [],
): string[] {
  if (model !== undefined && !isLaunchModel(model)) throw new ContentError("Invalid model.", 400);
  if (effort !== undefined && !EFFORT_LEVELS.includes(effort)) throw new ContentError("Invalid effort.", 400);
  const args: string[] = [];
  const boundary = existing.indexOf("--");
  const end = boundary < 0 ? existing.length : boundary;
  for (let i = 0; i < end; i++) {
    const arg = existing[i];
    const [flag] = arg.split("=", 1);
    if ((model && (flag === "--model" || flag === "-m" || (provider === "antigravity" && flag === "-model"))) ||
        (effort && ["--effort", "-effort", "--reasoning-effort", "--variant"].includes(flag))) {
      if (arg === flag) i++;
      continue;
    }
    if (model && ["codex", "opencode", "grok"].includes(provider) && /^-m./.test(arg)) continue;
    if (provider === "codex" && (flag === "--config" || arg.startsWith("-c"))) {
      const separate = arg === "-c" || arg === "--config";
      const config = separate ? existing[i + 1] : arg.replace(/^(?:--config=|-c=?)/, "");
      const key = /^\s*["']?(model|model_reasoning_effort)["']?\s*=/.exec(config ?? "")?.[1];
      if ((model && key === "model") || (effort && key === "model_reasoning_effort")) {
        if (separate) i++;
        continue;
      }
    }
    args.push(arg);
  }
  if (model) args.push("--model", model);
  if (effort) {
    if (provider === "codex") args.push("-c", `model_reasoning_effort=${JSON.stringify(effort)}`);
    else args.push(provider === "opencode" ? "--variant" : "--effort", effort);
  }
  return args.concat(existing.slice(end));
}
