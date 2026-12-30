import { createHash } from "node:crypto";
import { PROVIDER_NAMES } from "@infinite/attention";
import {
  FEED_MAX_POST_LENGTH,
  avatarInitials,
  sanitizeHandle,
  type FeedAgentStatus,
  type FeedLinkedEntity,
  type FeedProfile,
} from "@infinite/attention/feed";
import { feedPersonas, sensitiveFeedText } from "./feed-runner.js";

export type FeedProjectorEntity = Exclude<FeedLinkedEntity, { kind: "project" }>;

export type HostProfileInput = Pick<
  FeedProfile,
  "role" | "badge" | "status" | "joinedAt" | "lastActiveAt" | "provider" | "model"
> & {
  entity: FeedProjectorEntity;
  memberId?: string;
  title?: string;
};

export const COMPLETED_ENTITY_STATUSES = new Set([
  "ready-for-review",
  "merged",
  "no-change",
  "achieved",
  "no-opportunity",
  "limit-reached",
  "cancelled",
  "exited",
]);

export function digest(...parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
}

export function feedEntityId(entity: FeedProjectorEntity, memberId?: string): string {
  return digest("entity", entity.kind, entity.id, memberId);
}

export function displayText(raw: string, limit = FEED_MAX_POST_LENGTH): string {
  if (sensitiveFeedText(raw)) return "Sensitive text withheld";
  const text = raw.trim().replace(/\s+/g, " ");
  return text.length <= limit ? text : text.slice(0, limit - 1).trimEnd() + "…";
}

export function initialFields(at: string, name: string) {
  return {
    joinedAt: at,
    lastActiveAt: at,
    avatarInitials: avatarInitials(name),
    paused: false,
    mutedByOwner: false,
    followedByOwner: false,
    followerCount: 0,
    followingCount: 0,
    postCount: 0,
    heatScore: 0,
  };
}

function profileBio(role: string, provider: string | undefined, label: string): string {
  const name = provider && Object.hasOwn(PROVIDER_NAMES, provider)
    ? PROVIDER_NAMES[provider as keyof typeof PROVIDER_NAMES]
    : provider;
  if (role === "session") return `Solo ${name ? `${name} ` : ""}session on ${label}`;
  const words = role === "goal" || role === "team" || role === "mission"
    ? `${role} coordinator`
    : role.replaceAll("-", " ");
  return `${words.charAt(0).toUpperCase()}${words.slice(1)} on ${label}`;
}

export function hostProfile({
  entity,
  memberId,
  title,
  role,
  badge,
  status,
  joinedAt,
  lastActiveAt,
  provider,
  model,
}: HostProfileInput): FeedProfile {
  const id = feedEntityId(entity, memberId);
  const handle = sanitizeHandle(role).slice(0, 13) + "_" + id.slice(0, 10);
  const displayName = displayText(title || entity.label || role, 80);
  const palette = feedPersonas[Number.parseInt(id.slice(0, 2), 16) % feedPersonas.length];
  return {
    ...initialFields(joinedAt, displayName),
    id,
    handle,
    displayName,
    role,
    badge,
    status,
    paused: status === "paused",
    lastActiveAt,
    provider,
    model,
    tier: badge === "lead" ? "top" : "swarm",
    origin: "host-entity",
    bio: displayText(profileBio(role, provider, entity.label || `this ${entity.kind}`), 160),
    accentColor: palette.accentColor,
    bannerColor: palette.bannerColor,
    linkedEntity: entity,
  };
}

export function statusOf(status: string, pending: boolean): FeedAgentStatus {
  if (status === "paused") return "paused";
  if (COMPLETED_ENTITY_STATUSES.has(status) || status === "stopped") return "stopped";
  if (pending) return "needs-you";
  switch (status) {
    case "unavailable":
    case "recording-error":
    case "blocked":
      return "fault";
    case "queued":
    case "waiting":
    case "needs-input":
    case "needs-you":
      return "waiting";
    case "turn-finished":
    case "idle":
    case "reported":
      return "idle";
    default:
      return "working";
  }
}

export function recent<T extends { status: string }>(rows: T[], time: (row: T) => string): T[] {
  let finished = 0;
  return rows
    .slice()
    .sort((a, b) => time(b).localeCompare(time(a)))
    .filter(row => !COMPLETED_ENTITY_STATUSES.has(row.status) || finished++ < 12)
    .reverse();
}
