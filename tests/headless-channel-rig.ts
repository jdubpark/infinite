import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { HeadlessPermissionChannel, channelToken, type ChannelReply } from "../packages/host/src/permission-headless.js";
import { HeadlessChannelWorker, type ChannelWorkerHost } from "../packages/host/src/permission-headless-worker.js";
import type { PermissionAgentServices, PermissionPipeline } from "../packages/host/src/permission-agent-types.js";
import type { Session } from "../packages/host/src/types.js";

export function workerRig(replies: Array<ChannelReply | Error | Promise<ChannelReply>>, overrides: Partial<ChannelWorkerHost> = {}) {
  const records: Array<Record<string, unknown>> = [];
  const requests: unknown[] = [];
  const prompts: number[] = [];
  const closed: Array<[number, string]> = [];
  let now = Date.parse("2026-11-14T10:00:00.000Z");
  let ended = 0, resumed = 0, resumeFails = false;
  let resumeReply: ChannelReply | Error | Promise<ChannelReply> = { result: "ok" };
  const host: ChannelWorkerHost = {
    sessionId: randomUUID(), token: "0".repeat(64), socket: "/nonexistent",
    record: data => { records.push(data); return records.length; },
    openPrompt: () => { prompts.push(100 + prompts.length); return prompts.at(-1)!; },
    closePrompt: (id, label) => { closed.push([id, label]); },
    publish: () => {},
    resume: () => { resumed++; if (resumeFails) throw new Error("spawn failed"); },
    end: () => { ended++; },
    refusal: code => Object.assign(new Error(code), { code }),
    call: async (_socket, request) => {
      requests.push(request);
      if (request.op === "delivery") return { result: "recorded" };
      const reply = request.op === "resume" ? resumeReply : replies.shift() ?? { result: "none" };
      if (reply instanceof Error) throw reply;
      return reply;
    },
    now: () => now,
    ...overrides,
  };
  const channel = new HeadlessChannelWorker(host);
  const check = (body: unknown, run = String(channel.run)) => channel.check(body, run);
  const request = (body: unknown, run = String(channel.run)) => channel.request(body, run);
  const pre = (command: string, id: string, extra: Record<string, unknown> = {}, run = String(channel.run)) =>
    check({ hook_event_name: "PreToolUse", session_id: "native-1", tool_name: "Bash", tool_input: { command }, tool_use_id: id, ...extra }, run);
  return {
    channel, records, requests, prompts, closed, check, request, pre,
    get ended() { return ended; }, get resumed() { return resumed; },
    failResume() { resumeFails = true; }, advance(ms: number) { now += ms; },
    answerResume(reply: ChannelReply | Error | Promise<ChannelReply>) { resumeReply = reply; },
  };
}

export const decides = (w: ReturnType<typeof workerRig>) =>
  w.requests.filter(request => (request as { op?: string }).op === "decide") as Array<{ requestId: string; call: { toolUseId?: string } }>;
export const raise = (w: ReturnType<typeof workerRig>, command: string, extra: Record<string, unknown> = {}, run?: string) =>
  w.request({ hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command }, ...extra }, run);

export function hostRig(pipeline: PermissionPipeline | undefined, headless: Session["headless"] = { channel: true },
  extra: { team?: Session["team"]; teamLive?: (session: Session) => boolean; teamTask?: () => undefined } & Pick<PermissionAgentServices, "core" | "delivery"> = {}) {
  const root = realpathSync(mkdtempSync("/tmp/inf-headless-host-"));
  const key = randomBytes(32);
  const session = { id: randomUUID(), projectId: "rehearsal", provider: "claude", cwd: root, title: "T", initialPrompt: "do it", headless, ...(extra.team ? { team: extra.team } : {}) } as Session;
  const channel = new HeadlessPermissionChannel({
    key, runDir: root, services: { core: extra.core, pipeline, delivery: extra.delivery },
    sessions: { meta: () => ({ session }), list: async () => [{ id: session.id, status: "running", headless }] },
    ...(extra.teamLive ? { teamLive: extra.teamLive } : {}),
    ...(extra.team ? { teamTask: extra.teamTask ?? (() => ({ title: "Team task", text: "Run objective" })) } : {}),
  });
  const ask = (request: Record<string, unknown>) => channel.handle({ v: 1, sessionId: session.id, token: channelToken(key, session.id), ...request });
  return { channel, session, key, ask, done: () => rmSync(root, { recursive: true, force: true }) };
}
export const bash = (command: string, toolUseId = "toolu_1") => ({ toolName: "Bash", toolInput: { command }, toolUseId });
