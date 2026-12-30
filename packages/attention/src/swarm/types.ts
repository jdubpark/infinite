import type { Attention } from "../types.js";

export type MissionStatus = "planning" | "working" | "needs-input" | "paused" | "blocked" | "ready-for-review" | "cancelled";
export type SwarmUsage = { cost: number; messages?: number; pricing?: { unknown: number } };
export type SwarmModelProfile = { label: string; tier?: "light" | "strong"; provider?: string };
export type ProviderCapabilities = { observesToolInputs?: boolean };
export type SwarmSession = {
  id: string; title: string; provider: string; projectId: string; status: string; archivedAt?: string;
  attention?: Attention; usage?: SwarmUsage;
  managedBy?: { kind: "mission"; missionId: string; teamId?: string };
};

export type TeamStatus = "planning" | "discovering" | "implementing" | "integrating" | "verifying" | "reviewing" | "delivering"
  | "merged" | "needs-input" | "paused" | "blocked" | "ready-for-review" | "no-change" | "cancelled";

export type SwarmWaitReason = {
  kind: string;
  summary: string;
  memberId?: string;
  taskId?: string;
  since?: string;
  resetsAt?: string;
};

export type SwarmMember = {
  memberId: string; sessionId: string; role: string; revision: number; title: string; status: string;
  taskId?: string; provider?: string; modelProfile?: SwarmModelProfile; usage?: SwarmUsage;
  startedAt?: string; reportedAt?: string; lastActivityAt?: string; spinnerOnlySince?: string; pendingLimit?: boolean; stalledAt?: string; stoppedReason?: string;
};
export type SwarmTask = {
  id: string; title: string; status: "pending" | "running" | "waiting" | "integrated" | "blocked"; paths: string[];
  memberId?: string;
  changedPaths?: { paths: string[]; truncated: boolean };
};
export type SwarmTeam = {
  id: string; projectId: string; provider: string; title: string; status: TeamStatus; revision: number;
  createdAt: string; updatedAt: string; lastActivityAt?: string; baseCommit: string; headCommit?: string; missionId?: string;
  goal?: { id: string; cycle: number };
  lineup?: { coordinator: { tier?: "light" | "strong" } };
  members: SwarmMember[]; tasks: SwarmTask[];
  checks: { status: "running" | "passed" | "failed" | "interrupted"; revision: number }[];
  decisions: { id: string; revision: number; answer?: string }[];
  discovery?: { revision: number }; review?: { revision: number }; pullRequest?: unknown; deliveryReceipt?: unknown;
  permissions?: { maxDecisions: number }; permissionsRevokedAt?: string;
  permissionDecisions?: { targetSessionId: string; promptId: number; status: string }[];
  usage?: { total: SwarmUsage; unmeasuredMembers?: number };
  workers?: { limit: number; max: number; running: number; ready: number };
  waitReasons?: SwarmWaitReason[];
  held?: boolean;
  reason?: string;
};
export type SwarmMission = {
  id: string; title: string; status: MissionStatus; stopReason?: "deadline"; repoProjectIds?: string[];
  createdAt: string; updatedAt: string;
  coordinator?: { memberId: string; sessionId: string; status: "running" | "waiting" | "stopped" };
  subtasks: { id: string; repoProjectId: string; title: string; dependsOn: string[]; status: "queued" | "running" | "done" | "cancelled" | "blocked"; teamId?: string }[];
  decisions: { id: string; answer?: string }[];
  canAnswerPaused?: boolean;
  lineup?: { coordinator: SwarmModelProfile };
  usage?: { total: SwarmUsage; unmeasuredMembers?: number };
};
export type SwarmInput = {
  sessions: SwarmSession[];
  teams: SwarmTeam[];
  missions: SwarmMission[];
  providerCapabilities?: Record<string, ProviderCapabilities>;
  role?: string;
  now: number;
};

export const AGENT_STATES = ["needs-you", "in-review", "working", "waiting", "queued", "reported", "stopped", "fault"] as const;
export type AgentState = typeof AGENT_STATES[number];
export const STATE_LABEL: Record<AgentState, string> = {
  "needs-you": "needs you", "in-review": "in review", working: "working", waiting: "waiting",
  queued: "queued", reported: "reported", stopped: "stopped", fault: "fault",
};

export const STAGES = ["plan", "scout", "build", "integrate", "check", "review", "ship"] as const;
export type Stage = typeof STAGES[number];
export const STAGE_LABEL: Record<Stage, string> = { plan: "plan", scout: "scout", build: "build", integrate: "integ", check: "check", review: "review", ship: "ship" };

export type RoleCode = "PM" | "IC" | "SC" | "IM" | "IN" | "RV" | "EV" | "DL" | "PR" | "MC" | "SO";
export const ROLE_NAME: Record<RoleCode, string> = {
  PM: "Project manager", IC: "Intent checker", SC: "Scout", IM: "Implementer", IN: "Integrator", RV: "Reviewer", EV: "Evaluator", DL: "Delivery",
  PR: "Permission reviewer", MC: "Mission coordinator", SO: "Solo session",
};

export type Hold = "input" | "paused" | "blocked";
export type Terminal = "review-ready" | "merge-reported" | "no-change" | "cancelled";

export interface Agent {
  id: string;
  sessionId?: string;
  swarmId: string;
  unitId?: string;
  projectId?: string;
  role: RoleCode;
  stage?: Stage;
  state: AgentState;
  earlier: boolean;
  limited: boolean;
  stalled: boolean;
  spinnerOnly: boolean;
  observable: boolean;
  title: string;
  provider: string;
  model?: string;
  tier?: "light" | "strong";
  taskId?: string;
  tool?: string;
  lastActivityAt?: string;
  since?: string;
  costUsd?: number;
  unmeasured: 0 | 1;
}

type UnitBase = {
  id: string;
  swarmId: string;
  title: string;
  projectId: string;
  status: TeamStatus;
  revision: number;
  reached: Stage;
  checks: { passed: number; failed: number; running: number };
  workers?: { running: number; limit: number };
  agents: Agent[];
  side: Agent[];
  dependsOn: string[];
  waiting: number;
  costUsd?: number;
  unmeasured: number;
  goalCycle?: number;
  createdAt: string;
  lastActivityAt: string;
  baseCommit: string;
  headCommit?: string;
  tasks: SwarmTask[];
  waitReasons: SwarmWaitReason[];
  blockReason?: string;
};

export type LiveUnit = UnitBase & {
  live: true;
  active?: Stage;
  hold?: Hold;
  terminal?: undefined;
};

export type QuietUnit = UnitBase & {
  live: false;
  active?: undefined;
} & (
  | { hold?: undefined; terminal: Terminal }
  | { hold: Hold; terminal?: undefined }
);

export type Unit = LiveUnit | QuietUnit;

export interface Ghost { id: string; title: string; after: string[]; status: "queued" | "blocked" | "cancelled" }

type SwarmBase = {
  id: string;
  title: string;
  live: boolean;
  waiting: number;
  costUsd?: number;
  unmeasured: number;
  createdAt: string;
};

export type MissionSwarm = SwarmBase & {
  kind: "mission";
  repoProjectIds: string[];
  coordinator?: Agent;
  units: Unit[];
  ghosts: Ghost[];
};

export type TeamSwarm = SwarmBase & {
  kind: "team";
  units: Unit[];
};

export type SoloSwarm = SwarmBase & {
  kind: "solo";
  live: true;
  loose: Agent[];
};

export type Swarm = MissionSwarm | TeamSwarm | SoloSwarm;

export interface SwarmTotals {
  byState: Record<AgentState, number>;
  agents: number;
  waitingOnPerson: number;
  slots: { running: number; limit: number };
  costUsd: number;
  unmeasured: number;
}
export interface SwarmModel {
  live: Swarm[];
  held: (Pick<MissionSwarm, "id" | "title" | "repoProjectIds" | "waiting" | "costUsd" | "unmeasured"> & { status: MissionStatus; stopReason?: "deadline" })[];
  quiet: QuietUnit[];
  quietOlder: number;
  totals: SwarmTotals;
  waitsOn: "you" | "the owner";
}

