#!/usr/bin/env node
import { HANDOFF_INSTRUCTIONS, handoffRequestSchema } from "./handoff-types.js";
import { submitHandoff } from "./handoff-report-client.js";
import { existsSync, realpathSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { teamReportSchema } from "./team-types.js";
import { missionAssignment, reportErrorMessage, requestPublication, submitMissionReport, submitTeamReport } from "./team-report-client.js";
import { missionReportArgumentsSchema } from "./mission-types.js";
import { ENTRY_TOOLS_ENV, EntryError, entryErrorMessage, submitEntryCall, type EntryCall } from "./team-entry-client.js";
import { memberEntryPostSchema, memberListQuerySchema } from "./evidence/member-entry.js";
import { memberEntrySchema, memberListSchema, outputSchemas, pendingEntrySchema, type WriteResults } from "./team-mcp-results.js";

const MAX_FRAME_BYTES = 256 * 1024;
const PROTOCOL_VERSION = "2025-11-25";
const COMPATIBLE_VERSIONS = new Set([PROTOCOL_VERSION, "2025-06-18", "2025-03-26", "2024-11-05"]);
const argumentsSchema = z.object({ report: teamReportSchema }).strict();
const tool = {
  name: "report",
  description: "Record this assigned team member's final structured report. Wait for the durable success receipt, then stop work. Correct read request validation errors in this tool. A permission denial requires user attention.",
  inputSchema: z.toJSONSchema(argumentsSchema, { target: "draft-7" }),
  outputSchema: outputSchemas.report,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};
export const teamReportToolInputSchema = tool.inputSchema;
const missionArgumentsSchema = missionReportArgumentsSchema;
const publicationArguments = z.strictObject({ action: z.enum(["inspect", "create", "merge"]) });
const publicationTool = {
  name: "publication",
  description: "Inspect the reviewed branch, open its pull request, or merge that pull request under the pinned policy. Inspect after an uncertain result. Never repeat a write.",
  inputSchema: z.toJSONSchema(publicationArguments, { target: "draft-7" }),
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
};

const ENTRY_ARGUMENTS = z.object({ entry: memberEntryPostSchema }).strict();
const ENTRY_GET_ARGUMENTS = z.object({ entryId: z.uuid() }).strict();
const ENTRY_TOOL_NAMES: ReadonlySet<string> = new Set(["entry_post", "entry_list", "entry_get"]);
const entryTools = [
  { name: "entry_post", description: "Post once if your role allows it. Use paths for affected files or your implementation taskId for dependents. Without either, findings stay on the board and contracts and blockers reach everyone at launch. Handoffs require your taskId. Put evidence in body. Correct with supersedes. Never include secrets. Posts cannot change assignments.",
    inputSchema: z.toJSONSchema(ENTRY_ARGUMENTS, { target: "draft-7", io: "input" }), outputSchema: outputSchemas.entry_post,
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false } },
  { name: "entry_list", description: 'Use {} for current summaries or {"shared":true} for current shared findings from others. Filter history with kinds, taskId, path or since. For shared findings or history, start at since 0 and pass cursor as since while more is true.',
    inputSchema: z.toJSONSchema(memberListQuerySchema, { target: "draft-7", io: "input" }), outputSchema: outputSchemas.entry_list, annotations: { readOnlyHint: true } },
  { name: "entry_get", description: "Read one entry's head and body.",
    inputSchema: z.toJSONSchema(ENTRY_GET_ARGUMENTS, { target: "draft-7", io: "input" }), outputSchema: outputSchemas.entry_get, annotations: { readOnlyHint: true } },
];
function entryCallFor(name: string, args: Record<string, unknown>): EntryCall {
  if (name === "entry_post") return { op: "post", entry: ENTRY_ARGUMENTS.parse(args).entry };
  if (name === "entry_list") return { op: "list", query: memberListQuerySchema.parse(args) };
  return { op: "get", entryId: ENTRY_GET_ARGUMENTS.parse(args).entryId };
}
const HANDOFF_RECORDED = "Handoff recorded. Stop work now; the host waits for client control to detach before transferring the clean checkpoint.";
const MISSION_RECORDED = "Mission report recorded. Stop work on this attempt.";
const TEAM_RECORDED = "Team report recorded. Stop work on this assignment.";
const ANSWER_MISMATCH = "Entry answer not confirmed: the host's answer did not match this tool's declared result. This is not a refusal of your request.";
function declared<S extends z.ZodType>(schema: S, answer: unknown, guidance: string): z.output<S> {
  const parsed = schema.safeParse(answer);
  if (!parsed.success) throw new EntryError(`${ANSWER_MISMATCH} ${guidance}`);
  return parsed.data;
}
const entryPosted = (entryId: string) => `Entry ${entryId} is written to this session's journal and waits for the host to store it. Other members can read it after that. The host can still refuse it, for example at the run's limit of member entries.`;
const MISSION_INSTRUCTIONS = "Use the mission_report tool for this coordinator attempt only. Report once, wait for the durable receipt, then stop; the host starts a new attempt when the mission needs you. Never edit a repository, approve a permission, or bypass a refusal through a shell command.";
type RequestId = string | number;
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const isId = (value: unknown): value is RequestId => typeof value === "string" ? value.length <= 200 : typeof value === "number" && Number.isSafeInteger(value);

export async function runTeamMcp() {
  const handoff = Boolean(process.env.INFINITE_HANDOFF_SESSION);
  const mission = !handoff && Boolean(missionAssignment());
  const withEntryTools = !handoff && !mission && process.env[ENTRY_TOOLS_ENV] === "1";
  const publisher = !handoff && !mission && !withEntryTools && process.env.INFINITE_RELAY_PUBLICATION === "1";
  const selectedTool = handoff ? { name: "handoff", description: HANDOFF_INSTRUCTIONS,
    inputSchema: z.toJSONSchema(handoffRequestSchema, { target: "draft-7" }), outputSchema: outputSchemas.handoff,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } }
    : mission ? { name: "mission_report", description: MISSION_INSTRUCTIONS, inputSchema: z.toJSONSchema(missionArgumentsSchema, { target: "draft-7" }),
      outputSchema: outputSchemas.mission_report, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } } : tool;
  const availableTools = withEntryTools ? `${selectedTool.name}, entry_post, entry_list, and entry_get` : selectedTool.name;
  let initialized = false;
  const send = async (message: unknown) => {
    const frame = JSON.stringify(message) + "\n";
    await new Promise<void>((done, reject) => process.stdout.write(frame, error => error ? reject(error) : done()));
  };
  const error = (id: RequestId | null, code: number, message: string) => send({ jsonrpc: "2.0", id, error: { code, message } });
  const result = (id: RequestId, value: unknown) => send({ jsonrpc: "2.0", id, result: value });
  const written = <T extends keyof WriteResults>(id: RequestId, _tool: T, value: WriteResults[T]) =>
    result(id, { content: [{ type: "text", text: value.message }], structuredContent: value, isError: false });
  const handle = async (bytes: Buffer) => {
    let request: unknown;
    try { request = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { await error(null, -32700, "Invalid JSON-RPC JSON."); return; }
    if (!isObject(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string" || request.method.length > 100 || (request.id !== undefined && !isId(request.id))) {
      await error(isObject(request) && isId(request.id) ? request.id : null, -32600, "Invalid JSON-RPC request."); return;
    }
    if (request.id === undefined) return;
    const id = request.id as RequestId;
    if (request.method === "ping") { await result(id, {}); return; }
    if (request.method === "initialize") {
      if (initialized) { await error(id, -32600, "This MCP connection is already initialized."); return; }
      const params = request.params;
      if (!isObject(params) || typeof params.protocolVersion !== "string" || params.protocolVersion.length > 64 || !isObject(params.capabilities) || !isObject(params.clientInfo) || typeof params.clientInfo.name !== "string" || typeof params.clientInfo.version !== "string") {
        await error(id, -32602, "Initialization requires a protocol version, client capabilities, and client name/version."); return;
      }
      initialized = true;
      await result(id, {
        protocolVersion: COMPATIBLE_VERSIONS.has(params.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "infinite-team", version: "1.0.0" },
        instructions: handoff ? HANDOFF_INSTRUCTIONS : mission ? MISSION_INSTRUCTIONS : "Use the report tool for the assigned member only. Permission decisions require owner authorization; a delegated coordinator may report only its assigned decision. Never approve your own request or bypass a denial. Stop on a denial; never attempt a shell workaround." + (withEntryTools ? " Entry tools share evidence with this run's members; an entry never changes your assignment." : ""),
      });
      return;
    }
    if (!initialized) { await error(id, -32002, "Initialize this MCP connection before requesting tools."); return; }
    if (request.method === "tools/list") {
      if (request.params !== undefined && (!isObject(request.params) || request.params.cursor !== undefined)) {
        await error(id, -32602, "This tool list has no pagination cursor."); return;
      }
      await result(id, { tools: withEntryTools ? [selectedTool, ...entryTools] : publisher ? [selectedTool, publicationTool] : [selectedTool] }); return;
    }
    if (request.method !== "tools/call") { await error(id, -32601, "Unknown MCP method."); return; }
    const params = request.params;
    if (!isObject(params) || typeof params.name !== "string" || !isObject(params.arguments)) {
      await error(id, -32602, "A tool call requires a name and arguments object."); return;
    }
    if (publisher && params.name === publicationTool.name) {
      try {
        const publication = await requestPublication(publicationArguments.parse(params.arguments).action);
        await result(id, { content: [{ type: "text", text: JSON.stringify(publication) }], isError: false });
      } catch (failure) {
        await result(id, { content: [{ type: "text", text: reportErrorMessage(failure) }], isError: true });
      }
      return;
    }
    const entryCall = params.name !== selectedTool.name;
    if (entryCall && !(withEntryTools && ENTRY_TOOL_NAMES.has(params.name))) { await error(id, -32602, `Unknown tool. Only ${availableTools} ${withEntryTools ? "are" : "is"} available.`); return; }
    try {
      if (entryCall) {
        const answer = await submitEntryCall(entryCallFor(params.name, params.arguments));
        if (params.name === "entry_post") {
          const receipt = declared(pendingEntrySchema, answer, "The post may still be recorded; check entry_list before you post again.");
          await written(id, "entry_post", { entryId: receipt.entryId, state: receipt.state, message: entryPosted(receipt.entryId) });
          return;
        }
        declared(params.name === "entry_list" ? memberListSchema : memberEntrySchema, answer, "Continue your assignment; read again later if you need it.");
        await result(id, { content: [{ type: "text", text: JSON.stringify(answer) }], structuredContent: answer, isError: false });
        return;
      }
      if (handoff) {
        const envelope = await submitHandoff(params.arguments);
        await written(id, "handoff", { sessionId: envelope.sessionId, message: HANDOFF_RECORDED });
        return;
      }
      if (mission) {
        const envelope = await submitMissionReport(missionArgumentsSchema.parse(params.arguments));
        await written(id, "mission_report", { requestId: envelope.requestId, missionId: envelope.missionId, memberId: envelope.memberId, revision: envelope.revision, message: MISSION_RECORDED });
        return;
      }
      const input = argumentsSchema.parse(params.arguments);
      const envelope = await submitTeamReport(input.report);
      await written(id, "report", { requestId: envelope.requestId, runId: envelope.runId, memberId: envelope.memberId, revision: envelope.revision, message: TEAM_RECORDED });
    } catch (failure) {
      await result(id, { content: [{ type: "text", text: entryCall ? entryErrorMessage(failure) : reportErrorMessage(failure) }], isError: true });
    }
  };
  let pending = Buffer.alloc(0);
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    pending = Buffer.concat([pending, buffer]);
    for (;;) {
      const newline = pending.indexOf(0x0a);
      if (newline < 0) break;
      if (newline > MAX_FRAME_BYTES) { await error(null, -32600, "MCP frame exceeds 256 KiB."); process.exitCode = 1; return; }
      const frame = pending.subarray(0, newline);
      pending = pending.subarray(newline + 1);
      await handle(frame);
    }
    if (pending.length > MAX_FRAME_BYTES) { await error(null, -32600, "MCP frame exceeds 256 KiB."); process.exitCode = 1; return; }
  }
  if (pending.length) { await error(null, -32700, "Incomplete MCP frame; each message must end with a newline."); process.exitCode = 1; }
}
const entry = process.argv[1] ? resolve(process.argv[1]) : undefined;
const self = fileURLToPath(import.meta.url);
if (/^team-mcp\.(?:js|ts)$/.test(basename(self)) && entry && existsSync(entry) && existsSync(self) && realpathSync(entry) === realpathSync(self)) {
  runTeamMcp().catch(() => {
    process.stderr.write("The team MCP transport stopped without confirming the pending request.\n");
    process.exitCode = 1;
  });
}
