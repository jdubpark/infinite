import { createServer, type Server } from "node:net";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { matchDestructive } from "@infinite/attention";
import { MAX_SOCKET_PATH_BYTES, callJsonLineSocket, canonicalOrResolved, isTrustedPrivateDir, permissionChannelPath, runDirOf, socketDirOf, type SocketTarget } from "./ipc.js";
import { headlessLaunch } from "./launch.js";
import type { RelayPublication, RelayPublisherOperation } from "./relay-publisher.js";
import { INTERRUPT_CLASSES, REJECT_CODES, requesterNotice, type InterruptClass, type RejectCode } from "./permission-policy.js";
import { teamPermissionAssignment } from "./team-permission-adapter.js";
import type {
  HeadlessChannelStatus, HeadlessSessionStatus, HeadlessShadowedRule, PermissionAgentServices, PermissionHeadlessChannel,
  PermissionPipeline, PermissionRequest,
} from "./permission-agent-types.js";
import type { AuthorityCoordinator } from "./authority/coordinator.js";
import type { EffectGate, EffectPermit } from "./authority/effect-gate.js";
import type { AuthorityStamp } from "./authority/types.js";
import type { PermissionDelivery } from "./evidence/permission-journal.js";
import type { EvidenceStore } from "./evidence/store.js";
import type { AuditChainPort, PermissionAuditAction } from "./evidence/audit-chain.js";
import type { AuditGate } from "./audit/types.js";
import { isBuiltInProvider, type AgentProfile, type Event, type PermissionChannelView, type Session, type SessionProvider } from "./types.js";

export const CHANNEL_SOCKET = "permission-channel.sock";
export const channelSocketPath = (runDir: string) => join(runDir, CHANNEL_SOCKET);
export const CLASS_CHECK_MS = 10_000;
export const DECIDE_MS = 335_000;
const MAX_LINE = 512 * 1024;

export function channelToken(key: Buffer, sessionId: string): string {
  return createHmac("sha256", key).update(`infinite-permission-channel:${sessionId}`).digest("hex");
}

export function publicationToken(key: Buffer, sessionId: string): string {
  return createHmac("sha256", key).update(`infinite-publication-channel:${sessionId}`).digest("hex");
}

export function deliveryKey(key: Buffer, sessionId: string, decisionId: string): string {
  return createHmac("sha256", key).update(`infinite-permission-delivery:${sessionId}:${decisionId}`).digest("hex");
}

export interface ChannelCall {
  toolName: string;
  toolInput: Record<string, unknown>;
  toolUseId?: string;
  agentId?: string;
}

export type ChannelRequest =
  | { v: 1; op: "relay-publication"; sessionId: string; token: string; action: RelayPublisherOperation }
  | { v: 1; op: "class"; sessionId: string; token: string; call: ChannelCall }
  | { v: 1; op: "decide"; sessionId: string; token: string; call: ChannelCall; requestId: string }
  | { v: 1; op: "delivery"; sessionId: string; token: string; decisionId: string; deliveryKey: string; kind: PermissionDelivery["kind"]; detail?: string }
  | { v: 1; op: "resume"; sessionId: string; token: string; sessionRoot: string; decisionId?: string; deliveryKey?: string; call?: ChannelCall };

export type IssuedDecision = { decisionId: string; deliveryKey: string };

export type ChannelReply =
  | { result: "publication"; publication: RelayPublication }
  | { result: "not-served" }
  | { result: "not-ready" }
  | { result: "none" }
  | ({ result: "owner"; interruptClass: InterruptClass; rule: string; sessionRoot?: string } & Partial<IssuedDecision>)
  | ({ result: "allow"; acknowledge?: true } & IssuedDecision)
  | ({ result: "deny"; code: RejectCode; notice: string; interruptClass?: InterruptClass | "undeliverable" } & Partial<IssuedDecision>)
  | { result: "recorded" }
  | { result: "ok" }
  | { result: "withheld"; reason: "halted" | "stale" };

export async function channelCall(socket: string, request: ChannelRequest, timeoutMs: number): Promise<ChannelReply> {
  const reply = await callJsonLineSocket<unknown>(socket, request, {
    timeoutMs,
    timeoutMessage: "The permission channel did not answer in time",
    maxBytes: MAX_LINE,
    oversizedMessage: "Oversized permission channel reply",
    unavailableMessage: "The permission channel is unavailable",
  });
  if (reply === null || typeof reply !== "object" || Array.isArray(reply)) {
    throw new Error("Invalid permission channel reply");
  }
  const envelope = reply as ChannelReply & { error?: unknown };
  if (envelope.error) throw new Error("The permission channel refused the request");
  return envelope;
}

const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const bounded = (text: unknown, limit: number) => String(text ?? "").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, " ").slice(0, limit);

export function headlessAction(tool: string, input: Record<string, unknown>): string {
  const command = typeof input.command === "string" ? input.command : undefined;
  if (command !== undefined) return bounded(command, 2000);
  const path = typeof input.file_path === "string" ? input.file_path : typeof input.path === "string" ? input.path : undefined;
  return bounded(path !== undefined ? `${tool} ${path}` : `${tool} ${JSON.stringify(input)}`, 2000);
}

export function headlessAssignment(session: Pick<Session, "id" | "team">): string {
  const team = session.team;
  return team ? teamPermissionAssignment({ id: team.runId }, { role: team.role, ...(team.taskId ? { taskId: team.taskId } : {}) }) : session.id;
}

export function headlessTask(session: Pick<Session, "team" | "title" | "initialPrompt">, teamTask: ((session: Pick<Session, "team">) => { title: string; text: string } | undefined) | undefined): { title: string; text: string } | undefined {
  if (!session.team) return { title: bounded(session.title, 200), text: bounded(session.initialPrompt, 4000) };
  try { return teamTask?.(session); } catch { return undefined; }
}

function classRequestId(sessionId: string, call: ChannelCall): string {
  return `headless:${sessionId}:${call.toolUseId ?? createHash("sha256").update(JSON.stringify(call)).digest("hex")}`;
}

function permissionRoot(session: Session): string {
  return session.runtime?.transport === "sprite" ? session.runtime.sprite.cwd : realpathSync(session.cwd);
}

export function headlessRequest(session: Session, call: ChannelCall, id: string, task: { title: string; text: string }): PermissionRequest {
  if (!isBuiltInProvider(session.provider)) throw new Error("Custom drivers have no headless permission channel");
  const sessionRoot = permissionRoot(session);
  const input = call.toolInput;
  const action = headlessAction(call.toolName, input);
  const pattern = typeof input.command === "string" ? matchDestructive(input.command) : null;
  return {
    id,
    requester: {
      kind: "headless",
      sessionId: session.id,
      projectId: session.projectId,
      taskId: session.team?.runId ?? session.id,
      assignment: headlessAssignment(session),
      ...(session.team ? { role: session.team.role } : {}),
      provider: session.provider,
      ...(session.teamModelProfile?.model ? { model: session.teamModelProfile.model } : {}),
      sessionRoot,
      ...(session.runtime?.transport === "sprite" ? {} : { localCwd: sessionRoot }),
      scratchRoots: session.runtime?.transport === "sprite" ? [session.runtime.sprite.scratch] : [],
      task,
    },
    tool: call.toolName,
    input,
    action,
    ...(pattern ? { destructive: { pattern } } : {}),
    shape: { completeEvidence: true, oneShotAccept: true, oneShotReject: true, persistentOnly: false, trustPrompt: false },
    evidenceHash: sha256({ v: 1, kind: "headless", sessionId: session.id, sessionRoot, tool: call.toolName, input }),
    reuseKey: sha256({ v: 1, kind: "headless", projectId: session.projectId, ...(session.runtime?.transport === "sprite" ? { sprite: session.runtime.sprite.name } : {}), sessionRoot, tool: call.toolName, input }),
  };
}

function ruleCall(rule: string): ChannelCall | undefined {
  const match = /^([A-Za-z0-9_]+)\((.*)\)$/.exec(rule.trim());
  if (!match) return undefined;
  const [, tool, spec] = match;
  const literal = spec.replace(/(?::\*|\s\*|\*)$/, "").trim();
  if (!literal) return undefined;
  if (tool === "Bash") return { toolName: tool, toolInput: { command: literal } };
  if (["Read", "Write", "Edit", "MultiEdit", "NotebookEdit"].includes(tool)) return { toolName: tool, toolInput: { file_path: literal } };
  return undefined;
}

export interface HeadlessAdmission {
  record: NonNullable<Session["headless"]>;
  bootstrap?: { socket: string };
}

type Sessions = {
  meta(id: string): { session: Session };
  list(): Promise<Array<Record<string, unknown>>>;
};

export class HeadlessPermissionChannel implements PermissionHeadlessChannel {
  private servers: Server[] = [];
  private closed = false;
  private authority?: { coordinator: AuthorityCoordinator; effectGate: EffectGate };
  private listenGeneration = 0;
  constructor(private readonly options: {
    key: Buffer;
    runDir?: string;
    target?: SocketTarget;
    legacySockets?: () => readonly string[];
    sessions: Sessions;
    services: PermissionAgentServices;
    teamLive?: (session: Session) => boolean;
    teamSettled?: (runId: string) => boolean;
    requiresReceipt?: (session: Session) => boolean;
    publication?: (session: Session, action: RelayPublisherOperation) => Promise<RelayPublication>;
    teamTask?: (session: Pick<Session, "team">) => { title: string; text: string } | undefined;
    authority?: { coordinator: AuthorityCoordinator; effectGate: EffectGate };
    auditGate?: AuditGate;
    audit?: { store: EvidenceStore; port: AuditChainPort };
  }) {
    this.authority = options.authority;
  }

  useAuthority(authority: { coordinator: AuthorityCoordinator; effectGate: EffectGate }): void {
    this.authority = authority;
  }

  primarySocketPath(): string {
    return this.options.target ? permissionChannelPath(this.options.target) : channelSocketPath(this.options.runDir!);
  }

  private pipeline(): PermissionPipeline | undefined { return this.options.services.pipeline; }

  private halted(projectId: string): boolean {
    try { return this.pipeline()?.halted?.(projectId) === true; } catch { return true; }
  }

  private notReady(op: ChannelRequest["op"], projectId: string): ChannelReply {
    if (!this.halted(projectId)) return { result: "not-ready" };
    return op === "resume" ? { result: "withheld", reason: "halted" } : { result: "deny", code: "unavailable", notice: requesterNotice("unavailable") };
  }

  private teamServed(session: Session): boolean {
    if (!session.team) return true;
    const live = this.options.teamLive;
    if (!live) return false;
    try { return live(session) === true; } catch { return false; }
  }

  private issued(decisionId: string, sessionId: string): IssuedDecision {
    return { decisionId, deliveryKey: deliveryKey(this.options.key, sessionId, decisionId) };
  }

  private bound(sessionId: string, decisionId: unknown, key: unknown): decisionId is string {
    return typeof decisionId === "string" && decisionId.length >= 1 && decisionId.length <= 200 &&
      typeof key === "string" && /^[a-f0-9]{64}$/.test(key) &&
      timingSafeEqual(Buffer.from(key), Buffer.from(deliveryKey(this.options.key, sessionId, decisionId)));
  }

  private resumable(session: Session, request: Extract<ChannelRequest, { op: "resume" }>): ChannelReply {
    if (typeof request.sessionRoot !== "string" || request.sessionRoot.length < 1 || request.sessionRoot.length > 4096) throw new Error("invalid");
    const issued = request.decisionId !== undefined || request.deliveryKey !== undefined;
    if (issued && !this.bound(session.id, request.decisionId, request.deliveryKey)) throw new Error("unbound");
    const pipeline = this.pipeline();
    if (!session.headless?.channel || !pipeline) return { result: "withheld", reason: "stale" };
    let root: string | undefined;
    try { root = permissionRoot(session); } catch { root = undefined; }
    if (root !== request.sessionRoot) return { result: "withheld", reason: "stale" };
    if (!this.teamServed(session)) return { result: "withheld", reason: "stale" };
    if (this.halted(session.projectId)) return { result: "withheld", reason: "halted" };
    if (!issued) return { result: "withheld", reason: "stale" };
    const raw = (request as { call?: unknown }).call;
    const call = raw === undefined ? undefined : validCall(raw);
    if (raw !== undefined && !call) throw new Error("invalid");
    let applies: boolean;
    try {
      const task = call && headlessTask(session, this.options.teamTask);
      const again = call && task && headlessRequest(session, call, classRequestId(session.id, call), task);
      applies = (call === undefined || again !== undefined) && pipeline.applicable(request.decisionId!, again) === true;
    } catch { applies = false; }
    if (!applies) return { result: "withheld", reason: "stale" };
    return { result: "ok" };
  }

  admit(input: { provider: SessionProvider; profile: AgentProfile; session: Pick<Session, "projectId" | "team">; hooks: boolean }): HeadlessAdmission | undefined {
    if (!isBuiltInProvider(input.provider)) return undefined;
    const shape = headlessLaunch(input.provider, input.profile, Boolean(input.session.team));
    if (!shape.headless) return undefined;
    const refuse = (reason: string): HeadlessAdmission => ({ record: { channel: false, reason, ...(shape.allowlist.length ? { allowlist: shape.allowlist } : {}) } });
    if (input.session.team?.role === "permission-coordinator") return refuse("The permission agent's own turns are never served.");
    if (shape.unservable) return refuse(shape.unservable);
    if (!input.hooks) return refuse("The session starts without the host's hooks.");
    const pipeline = this.pipeline();
    if (!pipeline) return refuse("The permission pipeline is not on this host.");
    let served;
    try { served = pipeline.serves(input.session.projectId); } catch { return refuse("The permission pipeline could not be read."); }
    if (!served.served) return refuse(served.reason === "not-ready" ? "The host is not ready to serve permission requests." : "No owner act covers this project.");
    return { record: { channel: true, ...(shape.allowlist.length ? { allowlist: shape.allowlist } : {}) }, bootstrap: { socket: this.primarySocketPath() } };
  }

  private bindSocket(path: string): Promise<Server> {
    try {
      const info = lstatSync(path);
      if (!info.isSymbolicLink() && info.isSocket()) rmSync(path);
    } catch {}
    const server = createServer(connection => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      let handled = false;
      connection.setTimeout(10_000, () => connection.destroy());
      connection.on("error", () => {});
      connection.on("data", (rawChunk: Buffer | string) => {
        if (handled) return;
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk, "utf8");
        const newline = chunk.indexOf(0x0a);
        if (newline < 0) {
          bytes += chunk.length;
          if (bytes > MAX_LINE) {
            handled = true;
            chunks.length = 0;
            connection.destroy();
            return;
          }
          chunks.push(chunk);
          return;
        }
        if (bytes + newline + 1 > MAX_LINE) {
          handled = true;
          chunks.length = 0;
          connection.destroy();
          return;
        }
        handled = true;
        connection.pause();
        connection.setTimeout(0);
        const line = chunks.length === 0
          ? chunk.subarray(0, newline).toString("utf8")
          : Buffer.concat([...chunks, chunk.subarray(0, newline)], bytes + newline).toString("utf8");
        chunks.length = 0;
        let request: unknown;
        try {
          request = JSON.parse(line);
        } catch {
          if (!connection.destroyed) connection.end(JSON.stringify({ error: "invalid" }) + "\n");
          return;
        }
        this.handleWithPermit(request).then(
          ({ reply, permit }) => {
            if (!permit) {
              if (!connection.destroyed) connection.end(JSON.stringify(reply) + "\n");
              return;
            }
            const releaseOnce = () => { permit.release(); };
            try {
              if (connection.destroyed) { releaseOnce(); return; }
              if (permit.signal.aborted && reply.result === "allow") {
                connection.end(JSON.stringify({ result: "not-served" }) + "\n", releaseOnce);
                return;
              }
              connection.once("error", releaseOnce);
              connection.once("close", releaseOnce);
              connection.end(JSON.stringify(reply) + "\n", releaseOnce);
            } catch {
              releaseOnce();
            }
          },
          () => { if (!connection.destroyed) connection.end(JSON.stringify({ error: "refused" }) + "\n"); },
        );
      });
    });
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, () => {
        try { chmodSync(path, 0o600); } catch {}
        resolve(server);
      });
    });
  }

  private migrationSocketPaths(primary: string): string[] {
    const seen = new Set<string>([`${canonicalOrResolved(dirname(primary))}\0${basename(primary)}`]);
    const extras: string[] = [];
    const addCandidate = (candidate: string) => {
      if (Buffer.byteLength(candidate) > MAX_SOCKET_PATH_BYTES) return;
      const trustedDir = isTrustedPrivateDir(dirname(candidate));
      if (!trustedDir) return;
      const path = join(trustedDir, basename(candidate));
      const key = `${canonicalOrResolved(trustedDir)}\0${basename(path)}`;
      if (seen.has(key)) return;
      seen.add(key);
      extras.push(path);
    };
    if (this.options.target && typeof this.options.target !== "string" && this.options.target.socketDir !== undefined) {
      const legacyDir = runDirOf(this.options.target);
      if (canonicalOrResolved(legacyDir) !== canonicalOrResolved(socketDirOf(this.options.target)))
        addCandidate(channelSocketPath(legacyDir));
    }
    for (const extra of this.options.legacySockets?.() ?? []) addCandidate(extra);
    return extras;
  }

  async listen(): Promise<void> {
    if (this.closed) return;
    const gen = ++this.listenGeneration;
    const primary = this.primarySocketPath();
    const paths = [primary, ...this.migrationSocketPaths(primary)];
    const bound: Server[] = [];
    try {
      for (const path of paths) {
        if (this.closed || gen !== this.listenGeneration) break;
        const server = await this.bindSocket(path);
        if (this.closed || gen !== this.listenGeneration) {
          server.close();
          break;
        }
        bound.push(server);
        this.servers.push(server);
      }
    } catch (error) {
      for (const server of bound) server.close();
      this.servers = this.servers.filter(server => !bound.includes(server));
      throw error;
    }
  }

  close() {
    this.closed = true;
    this.listenGeneration += 1;
    for (const server of this.servers) server.close();
    this.servers = [];
  }

  async handle(raw: unknown): Promise<ChannelReply> {
    const { reply, permit } = await this.handleWithPermit(raw);
    permit?.release();
    return reply;
  }

  private async handleWithPermit(raw: unknown): Promise<{ reply: ChannelReply; permit?: EffectPermit }> {
    const request = raw as ChannelRequest;
    if (!request || typeof request !== "object" || request.v !== 1 || typeof request.sessionId !== "string" ||
        !/^[a-f0-9-]{36}$/.test(request.sessionId) || typeof request.token !== "string" || !/^[a-f0-9]{64}$/.test(request.token))
      throw new Error("invalid");
    const sign = request.op === "relay-publication" ? publicationToken : channelToken;
    const expected = Buffer.from(sign(this.options.key, request.sessionId));
    if (!timingSafeEqual(Buffer.from(request.token), expected)) throw new Error("unbound");
    const session = this.options.sessions.meta(request.sessionId).session;
    if (!isBuiltInProvider(session.provider)) return { reply: { result: "not-served" } };
    if (request.op === "relay-publication") {
      if (session.id !== request.sessionId || session.team?.role !== "delivery" || session.runtime?.transport !== "sprite" ||
          Object.keys(request).length !== 5 || !["inspect", "create", "merge"].includes(request.action) ||
          !this.options.publication) throw new Error("unbound");
      return { reply: { result: "publication", publication: await this.options.publication(session, request.action) } };
    }
    if (request.op === "delivery") {
      if (!this.bound(session.id, request.decisionId, request.deliveryKey) || !["intent", "receipt", "refusal", "uncertain", "stale"].includes(request.kind))
        throw new Error("unbound");
      const pipeline = this.pipeline();
      const audit = this.options.audit;
      const appendAudit = audit
        ? (tx: import("./evidence/types.js").EvidenceTx) => {
            audit.port.appendInTx(tx, {
              action: `permission.delivery.${request.kind}` as PermissionAuditAction,
              actor: "host:permission-headless",
              objectId: request.decisionId,
              ...(session.team?.runId ? { runId: session.team.runId } : {}),
              detail: { decisionId: request.decisionId, sessionId: session.id, channel: "headless", kind: request.kind },
            });
          }
        : undefined;
      if (pipeline) {
        pipeline.recordDelivery(
          request.decisionId,
          request.kind,
          request.detail === undefined ? undefined : bounded(request.detail, 500),
          appendAudit,
        );
      } else if (audit && appendAudit) {
        audit.store.write(appendAudit);
      }
      return { reply: { result: "recorded" } };
    }
    const pipeline = this.pipeline(), served = pipeline?.serves(session.projectId);
    const ready = served?.served ? !session.team || this.options.services.delivery?.active?.() !== false : served?.reason === "not-covered";
    const unready = session.headless?.channel && !ready || session.team && this.options.teamSettled?.(session.team.runId) === false;
    if (unready && request.op !== "class") return { reply: this.notReady(request.op, session.projectId) };
    if (request.op === "resume") return { reply: this.resumable(session, request) };
    const call = validCall((request as { call?: unknown }).call);
    if (!call || (request.op !== "class" && request.op !== "decide")) throw new Error("invalid");
    if (unready) {
      const built = headlessRequest(session, call, classRequestId(session.id, call), { title: "", text: "" }), { core } = this.options.services;
      const match = pipeline ? pipeline.classOf(built) : !core || core.classify(built, INTERRUPT_CLASSES);
      return { reply: match ? this.notReady(request.op, session.projectId) : { result: "none" } };
    }
    if (!session.headless?.channel || !pipeline || !served?.served || !this.teamServed(session)) return { reply: { result: "not-served" } };
    const task = headlessTask(session, this.options.teamTask);
    if (!task) return { reply: { result: "not-served" } };
    if (request.op === "class") {
      const built = headlessRequest(session, call, classRequestId(session.id, call), task);
      const match = pipeline.classOf(built);
      if (!match) return { reply: { result: "none" } };
      let outcome;
      try { outcome = await pipeline.decide(built); } catch { outcome = undefined; }
      if (outcome?.kind === "not-served") return { reply: { result: outcome.reason === "not-ready" ? "not-ready" : "not-served" } };
      if (outcome?.kind === "held") return { reply: { result: "deny", code: "unavailable", notice: requesterNotice("unavailable") } };
      if (outcome?.kind === "owner")
        return { reply: { result: "owner", interruptClass: outcome.interruptClass, rule: match.rule, sessionRoot: built.requester.sessionRoot, ...this.issued(outcome.decisionId, session.id) } };
      const decided = outcome && "decisionId" in outcome && typeof outcome.decisionId === "string" ? this.issued(outcome.decisionId, session.id) : undefined;
      if (decided) pipeline.recordDelivery(decided.decisionId, "refusal", "Headless: a class call got no owner decision; it was denied with needs-owner.");
      return { reply: { result: "deny", code: "needs-owner", notice: requesterNotice("needs-owner"), interruptClass: match.interruptClass, ...(decided ?? {}) } };
    }
    if (typeof request.requestId !== "string" || !/^headless:[a-f0-9-]{36}:[A-Za-z0-9_:-]{1,200}$/.test(request.requestId)) throw new Error("invalid");
    let preReviewStamp: AuthorityStamp | undefined;
    if (this.authority) {
      try {
        preReviewStamp = this.authority.coordinator.captureStamp([
          { kind: "project-halt", scopeId: session.projectId },
          { kind: "delegation", scopeId: session.projectId },
          { kind: "enrollment", scopeId: session.projectId },
        ]);
      } catch (error) {
        const code = (error as { code?: string })?.code;
        if (code === "halt-active") return { reply: { result: "deny", code: "unavailable", notice: requesterNotice("unavailable") } };
        return { reply: { result: "not-served" } };
      }
    }
    const built = headlessRequest(session, call, request.requestId, task);
    let outcome;
    try { outcome = await pipeline.decide(built, { signal: AbortSignal.timeout(DECIDE_MS - 5_000) }); }
    catch { return { reply: { result: "deny", code: "unavailable", notice: requesterNotice("unavailable") } }; }
    if (outcome.kind === "not-served") return { reply: { result: outcome.reason === "not-ready" ? "not-ready" : "not-served" } };
    if (outcome.kind === "held") return { reply: { result: "deny", code: "unavailable", notice: requesterNotice("unavailable") } };
    if (outcome.kind === "undeliverable")
      return { reply: { result: "deny", code: "needs-owner", notice: requesterNotice("needs-owner"), interruptClass: "undeliverable" } };
    const issued = this.issued(outcome.decisionId, session.id);
    if (outcome.kind === "owner") {
      pipeline.recordDelivery(outcome.decisionId, "refusal", "Headless: a call that the rules left open cannot wait for the owner; it was denied with needs-owner.");
      return { reply: { result: "deny", code: "needs-owner", notice: requesterNotice("needs-owner"), ...issued, interruptClass: outcome.interruptClass } };
    }
    let permit: EffectPermit | undefined;
    if (this.authority) {
      if (!preReviewStamp) {
        pipeline.recordDelivery(outcome.decisionId, "stale", "Headless: pre-review authority stamp was missing.");
        return { reply: { result: "not-served" } };
      }
      const acquired = await this.authority.effectGate.acquireEffect(
        preReviewStamp,
        (candidate, opts) => this.authority!.coordinator.verifyStamp(candidate, opts),
      );
      if (!acquired.ok) {
        if (acquired.code === "halt-active") {
          pipeline.recordDelivery(outcome.decisionId, "stale", "Headless: an owner halt covers the project; the verdict was withheld and the call was denied as unavailable.");
          return { reply: { result: "deny", code: "unavailable", notice: requesterNotice("unavailable") } };
        }
        pipeline.recordDelivery(outcome.decisionId, "stale", "Headless: the decision authority retired before delivery.");
        return { reply: { result: "not-served" } };
      }
      permit = acquired.permit;
    }
    try {
      const live = (() => {
        try {
          if (permit?.signal.aborted) return false;
          const now = this.options.sessions.meta(session.id).session;
          const again = headlessTask(now, this.options.teamTask);
          return now.provider === session.provider && permissionRoot(now) === built.requester.sessionRoot && again?.text === task.text &&
            this.teamServed(session) && pipeline.applicable(outcome.decisionId, built);
        } catch { return false; }
      })();
      if (!live) {
        permit?.release();
        let halted: boolean;
        try { halted = pipeline.halted?.(session.projectId) === true; } catch { halted = true; }
        if (halted) {
          pipeline.recordDelivery(outcome.decisionId, "stale", "Headless: an owner halt covers the project; the verdict was withheld and the call was denied as unavailable.");
          return { reply: { result: "deny", code: "unavailable", notice: requesterNotice("unavailable") } };
        }
        pipeline.recordDelivery(outcome.decisionId, "stale", "Headless: the decision no longer applies; the call was left to the provider, which denies it.");
        return { reply: { result: "not-served" } };
      }
      if (this.options.auditGate && !this.options.auditGate.allows("permission-reuse")) {
        permit?.release();
        pipeline.recordDelivery(outcome.decisionId, "refusal", "Headless: the audit gate holds permission reuse.");
        return { reply: { result: "deny", code: "unavailable", notice: requesterNotice("unavailable") } };
      }
      const audit = this.options.audit;
      if (outcome.kind === "reject") {
        const code = (REJECT_CODES as readonly string[]).includes(outcome.code) ? outcome.code : "unavailable";
        try {
          pipeline.recordDelivery(
            outcome.decisionId,
            "intent",
            "Headless deny returned to the session's hook.",
            audit
              ? tx => {
                  audit.port.appendInTx(tx, {
                    action: "permission.delivery.intent",
                    actor: "host:permission-headless",
                    objectId: outcome.decisionId,
                    ...(session.team?.runId ? { runId: session.team.runId } : {}),
                    detail: { decisionId: outcome.decisionId, requestId: request.requestId, sessionId: session.id, channel: "headless", kind: "intent", choice: "reject", rejectCode: code },
                  });
                }
              : undefined,
          );
        } catch {
          permit?.release();
          return { reply: { result: "deny", code: "unavailable", notice: requesterNotice("unavailable") } };
        }
        return { reply: { result: "deny", code, notice: requesterNotice(code), ...issued }, permit };
      }
      if (built.destructive && !outcome.strongTier) {
        permit?.release();
        pipeline.recordDelivery(outcome.decisionId, "refusal", "Headless: a destructive call needs a strong verdict; it was denied.");
        return { reply: { result: "deny", code: "uncertain", notice: requesterNotice("uncertain"), ...issued } };
      }
      try {
        pipeline.recordDelivery(
          outcome.decisionId,
          "intent",
          "Headless allow returned to the session's hook.",
          audit
            ? tx => {
                audit.port.appendInTx(tx, {
                  action: "permission.delivery.intent",
                  actor: "host:permission-headless",
                  objectId: outcome.decisionId,
                  ...(session.team?.runId ? { runId: session.team.runId } : {}),
                  detail: { decisionId: outcome.decisionId, requestId: request.requestId, sessionId: session.id, channel: "headless", kind: "intent", choice: "accept" },
                });
              }
            : undefined,
        );
      } catch {
        permit?.release();
        return { reply: { result: "deny", code: "unavailable", notice: requesterNotice("unavailable") } };
      }
      return { reply: { result: "allow", ...issued, ...(this.options.requiresReceipt?.(session) && { acknowledge: true }) }, permit };
    } catch (error) {
      permit?.release();
      throw error;
    }
  }

  async status(): Promise<HeadlessChannelStatus> {
    const sessions: HeadlessSessionStatus[] = [];
    const shadowed: HeadlessShadowedRule[] = [];
    const pipeline = this.pipeline();
    for (const row of await this.options.sessions.list()) {
      const status = row.status;
      if (status !== "running" && status !== "starting") continue;
      if (!row.headless) continue;
      const id = String(row.id);
      let session: Session;
      try { session = this.options.sessions.meta(id).session; } catch { continue; }
      if (!isBuiltInProvider(session.provider) || !session.headless) continue;
      const view = row.permissionChannel as PermissionChannelView | undefined;
      if (!session.headless.channel) {
        sessions.push({
          sessionId: id, projectId: session.projectId, title: bounded(session.title, 200), provider: session.provider,
          state: "not-served", reason: session.headless.reason ?? "The permission channel does not serve this launch.",
        });
      } else if (view?.served) {
        sessions.push({
          sessionId: id, projectId: session.projectId, title: bounded(session.title, 200), provider: session.provider,
          state: "served", ...(view.waiting ? { waiting: view.waiting } : {}),
        });
      } else {
        sessions.push({
          sessionId: id, projectId: session.projectId, title: bounded(session.title, 200), provider: session.provider,
          state: "admitted", reason: "No hook call of this session has arrived; it behaves as before.",
        });
      }
      if (!session.headless.channel || !pipeline) continue;
      const task = headlessTask(session, this.options.teamTask);
      if (!task) continue;
      for (const rule of session.headless.allowlist ?? []) {
        const call = ruleCall(rule);
        if (!call) continue;
        try {
          const match = pipeline.classOf(headlessRequest(session, call, `headless:${id}:shadow`, task));
          if (match) shadowed.push({ sessionId: id, rule, interruptClass: match.interruptClass, classRule: match.rule });
        } catch {}
      }
    }
    return { sessions, shadowed };
  }
}

function validCall(value: unknown): ChannelCall | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const call = value as Partial<ChannelCall>;
  if (typeof call.toolName !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(call.toolName) ||
      !call.toolInput || typeof call.toolInput !== "object" || Array.isArray(call.toolInput) ||
      (call.toolUseId !== undefined && (typeof call.toolUseId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(call.toolUseId))) ||
      (call.agentId !== undefined && (typeof call.agentId !== "string" || call.agentId.length > 128)))
    return undefined;
  return { toolName: call.toolName, toolInput: call.toolInput, ...(call.toolUseId ? { toolUseId: call.toolUseId } : {}), ...(call.agentId ? { agentId: call.agentId } : {}) };
}

export function deferredCallOpen(events: (after: number, limit: number) => { events: Event[]; cursor: number; more: boolean }): boolean {
  const open = new Set<string>();
  let cursor = 0;
  for (;;) {
    const page = events(cursor, 200);
    for (const event of page.events) {
      const channel = (event.data as { permissionChannel?: { event?: string; callId?: string } }).permissionChannel;
      if (!channel?.callId) continue;
      if (channel.event === "deferred") open.add(channel.callId);
      else if (channel.event === "delivered") open.delete(channel.callId);
    }
    if (!page.more) return open.size > 0;
    cursor = page.cursor;
  }
}
