import { z } from "zod";
import type { ThreadHistoryPage } from "./wave-p1-types.js";

const identifier = z.string().regex(/^[a-z0-9-]{1,80}$/);
const projectIds = z.array(identifier).min(1).max(128).refine(ids => new Set(ids).size === ids.length, "List each project once.");
export const mcpConnectorSchema = z.object({
  id: identifier,
  name: z.string().trim().min(1).max(80),
  tokenHash: z.string().regex(/^[a-f0-9]{64}$/),
  projectIds,
}).strict();
export const mcpConfigSchema = z.object({
  port: z.number().int().min(0).max(65535),
  origin: z.url().refine(value => {
    const url = new URL(value);
    const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
    return (url.protocol === "https:" || (url.protocol === "http:" && loopback))
      && !url.username && !url.password && !url.search && !url.hash && url.pathname === "/";
  }, "Use an HTTPS origin, or HTTP loopback for local verification."),
  connectors: z.array(mcpConnectorSchema).min(1).max(16)
    .refine(items => new Set(items.map(item => item.id)).size === items.length, "Connector IDs must be unique.")
    .refine(items => new Set(items.map(item => item.tokenHash)).size === items.length, "Connector credentials must be unique."),
}).strict();
export type McpConfig = z.infer<typeof mcpConfigSchema>;
export type McpConnector = z.infer<typeof mcpConnectorSchema>;
export interface ConnectorSource { kind: "connector"; id: string; name: string }

export const mcpStartSchema = z.object({
  requestId: z.uuid(),
  projectId: identifier,
  objective: z.string().trim().min(1).max(24000),
  title: z.string().trim().min(1).max(100).optional(),
}).strict();
export const mcpGetSchema = z.object({ runId: z.uuid() }).strict();
export const mcpReplySchema = z.object({
  runId: z.uuid(), requestId: z.uuid(), revision: z.number().int().min(1),
  text: z.string().trim().min(1).max(8000), decisionId: z.uuid().optional(),
}).strict();
export const mcpControlSchema = z.object({
  runId: z.uuid(), requestId: z.uuid(), revision: z.number().int().min(1),
  action: z.enum(["pause", "resume", "cancel"]),
}).strict();
export const mcpThreadHistorySchema = z.object({
  threadId: z.string().regex(/^[a-zA-Z0-9_-]{1,200}$/),
  projectId: identifier.optional(),
  beforeTurnIndex: z.number().int().min(0).refine(Number.isSafeInteger).optional(),
  limit: z.number().int().min(1).max(100).refine(Number.isSafeInteger).optional(),
}).strict();
export type McpStartInput = z.infer<typeof mcpStartSchema>;
export type McpReplyInput = z.infer<typeof mcpReplySchema>;
export type McpControlInput = z.infer<typeof mcpControlSchema>;
export type McpThreadHistoryInput = z.infer<typeof mcpThreadHistorySchema>;
export interface McpProjectList { projects: { id: string; name: string }[] }
export interface McpRequestView {
  runId: string;
  projectId: string;
  title: string;
  status: "queued" | "planning" | "working" | "needs-input" | "paused" | "blocked" | "ready-for-review" | "cancelled";
  revision?: number;
  tracking: { state: "pending" | "linked"; identifier?: string; url?: string };
  questions: { id: string; question: string; options: string[]; recommendation?: { answers: string[]; reason: string } }[];
  result?: { kind: "agent-report"; summary: string };
  message?: string;
  availableActions: ("reply" | "pause" | "resume" | "cancel")[];
}
type Result<T> = T | Promise<T>;
export interface McpServerDeps {
  readThreadHistory?: (input: McpThreadHistoryInput) => Result<(ThreadHistoryPage & { projectId?: string }) | undefined>;
}
export interface McpRequestApi {
  listProjects(connectorId: string): Result<McpProjectList>;
  startRequest(connectorId: string, input: McpStartInput): Result<McpRequestView>;
  getRequest(connectorId: string, runId: string): Result<McpRequestView>;
  replyToRequest(connectorId: string, input: McpReplyInput): Result<McpRequestView>;
  controlRequest(connectorId: string, input: McpControlInput): Result<McpRequestView>;
}
export class McpRequestError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = "McpRequestError"; }
}
