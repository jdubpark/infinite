import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { ContentError } from "./session-content.js";
import { TEAM_ROLE_VALUES } from "./team-role.js";
import type { NativeContinuation, TeamAssignment, TeamModelProfile } from "./team-types.js";
import type { RuntimeProcess } from "./team-retirement.js";
import {
  isBuiltInProvider, type ExecutionIdentity, type LaptopWorkspace, type Receipt, type Session,
  type SessionProvider, type SessionPurpose, type SwarmSessionAssignment, type TeamMemberAssignment,
} from "./types.js";

export interface CreateSession {
  requestId: string; provider: SessionProvider; projectId: string; title: string; generatedTitle?: true; prompt: string;
  nativeArgs?: string[]; localUi?: boolean; transport?: "pty" | "headless"; protocol?: "jsonl" | "text"; cwd?: string;
  workspace?: LaptopWorkspace & { token: string }; resumedFrom?: string;
  resumeNativeSession?: { id: string; source: "hook" | "protocol" }; continuation?: NativeContinuation;
}
export type ManagedCreateSession = CreateSession & { recordedCodeMode?: true };
export type LaunchRequest = ManagedCreateSession & {
  team?: TeamAssignment; teamCwd?: string; swarm?: SwarmSessionAssignment; swarmCwd?: string; teamModelProfile?: TeamModelProfile;
  purpose?: SessionPurpose; executionIdentity?: ExecutionIdentity; configId?: string;
};
export interface StoredTeamRetirement {
  state: "stopping" | "retired"; requestId: string; identity: string; sessionId: string; seq: number;
  agentUid: number | null; known: RuntimeProcess[]; at: string; stoppedAt?: string;
  processes?: RuntimeProcess[]; unsignalable?: number[];
}
export interface StoredTeamPermissionExpansion { digest: string; promptKey: string; receipt: Receipt; at: string; }
export interface TeamPermissionExpansionLedger { version: 1; requests: Record<string, StoredTeamPermissionExpansion>; prompts: Record<string, string>; }

export function projectCwd(projectPath: string, cwd?: string): string {
  const root = realpathSync(projectPath);
  if (cwd === undefined || cwd === "") return root;
  if (isAbsolute(cwd) || cwd.includes("\\") || cwd.split("/").some(part => !part || part === "." || part === "..") || /[\x00-\x1f\x7f]/.test(cwd))
    throw new ContentError("The session directory must be inside its project", 400);
  const directory = realpathSync(resolve(root, cwd));
  const child = relative(root, directory);
  if (isAbsolute(child) || child === ".." || child.startsWith("../") || !statSync(directory).isDirectory()) throw new ContentError("The session directory must be inside its project", 400);
  return directory;
}

export const validAssignment = (value: unknown): value is TeamMemberAssignment => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Partial<TeamAssignment>;
  return typeof candidate.runId === "string" && typeof candidate.memberId === "string" &&
    Number.isInteger(candidate.revision) &&
    (TEAM_ROLE_VALUES as readonly string[]).includes(candidate.role ?? "") &&
    (candidate.taskId === undefined || typeof candidate.taskId === "string");
};

export const sameAssignment = (left: TeamAssignment | undefined, right: TeamAssignment) =>
  Boolean(left && left.runId === right.runId && left.memberId === right.memberId &&
    left.revision === right.revision && left.role === right.role && left.taskId === right.taskId);

export function assertDelegable(session: Pick<Session, "provider">) {
  if (session.provider === "codex") throw new ContentError("Only the owner can answer a Codex request", 403);
  if (!isBuiltInProvider(session.provider)) throw new ContentError("Only the owner can answer a custom driver request", 403);
}
