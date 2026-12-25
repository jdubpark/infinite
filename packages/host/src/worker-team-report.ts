import { createHash } from "node:crypto";
import { HookPayloadError, type HookReply } from "./hooks.js";
import { permissionChannelPath } from "./ipc.js";
import { channelCall, publicationToken } from "./permission-headless.js";
import { publicationRequestSchema } from "./team-report-client.js";
import { missionReportEnvelopeSchema, type RecordedMissionReportEnvelope } from "./mission-types.js";
import { planCredentialRefusal, screenMissionEnvelope, type CredentialRefusal, type ReadStopReport } from "./team-plan-credentials.js";
import { reportRefusal, teamReportEnvelopeSchema, type recordedTeamReportEnvelopeSchema, type TeamAssignment, type TeamReport } from "./team-types.js";
import type { Bootstrap } from "./types.js";

type Receipt = { requestId: string; digest: string };

export function recordMissionReport(body: unknown, team: TeamAssignment | undefined, running: boolean,
  prior: Receipt | undefined, append: (report: RecordedMissionReportEnvelope) => void): Receipt {
  const parsed = missionReportEnvelopeSchema.safeParse(body);
  if (!parsed.success || team?.role !== "mission-coordinator") throw new HookPayloadError(400);
  const report = parsed.data;
  if (report.missionId !== team.runId || report.memberId !== team.memberId || report.revision !== team.revision)
    throw new HookPayloadError(403);
  const digest = createHash("sha256").update(JSON.stringify(report)).digest("hex");
  if (prior) {
    if (prior.requestId !== report.requestId || prior.digest !== digest) throw new HookPayloadError(409);
    return prior;
  }
  if (!running) throw new HookPayloadError(409);
  append(screenMissionEnvelope(report));
  return { requestId: report.requestId, digest };
}

export function createTeamReportRoute(config: Pick<Bootstrap, "runDir" | "socketDir" | "session" | "permissionChannel">,
  key: Buffer, host: {
    running(): boolean;
    receipt(): Receipt | undefined;
    readRefusal(report: TeamReport): string | CredentialRefusal | ReadStopReport | undefined;
    record(report: ReturnType<typeof recordedTeamReportEnvelopeSchema.parse>, receipt: Receipt): void;
  }) {
  const { session } = config, { team } = session;
  let publishing = false;
  return async (body: unknown): Promise<HookReply | void> => {
    if (publishing) throw new HookPayloadError(409);
    if (!team || team.role === "mission-coordinator") throw new HookPayloadError(400);
    if (body && typeof body === "object" && "publication" in body) {
      const parsed = publicationRequestSchema.safeParse(body);
      if (!parsed.success) throw new HookPayloadError(400);
      const { runId, memberId, revision, publication: action } = parsed.data;
      if (session.runtime?.transport !== "sprite" || team.role !== "delivery" || team.runId !== runId ||
          team.memberId !== memberId || team.revision !== revision) throw new HookPayloadError(403);
      if (!host.running() || host.receipt()) throw new HookPayloadError(409);
      publishing = true;
      try {
        const socket = config.permissionChannel?.socket ?? permissionChannelPath({ runDir: config.runDir, socketDir: config.socketDir });
        const reply = await channelCall(socket, { v: 1, op: "relay-publication", sessionId: session.id,
          token: publicationToken(key, session.id), action }, 55_000);
        if (reply.result !== "publication" || !host.running() || host.receipt()) throw new HookPayloadError(409);
        return { publication: reply.publication };
      } catch { throw new HookPayloadError(409); }
      finally { publishing = false; }
    }
    const parsed = teamReportEnvelopeSchema.safeParse(body);
    if (!parsed.success) throw new HookPayloadError(400);
    const report = parsed.data;
    if (report.runId !== team.runId || report.memberId !== team.memberId || report.revision !== team.revision)
      throw new HookPayloadError(403);
    const digest = createHash("sha256").update(JSON.stringify(report)).digest("hex");
    const prior = host.receipt();
    if (prior) {
      if (prior.requestId !== report.requestId || prior.digest !== digest) throw new HookPayloadError(409);
      return;
    }
    if (!host.running()) throw new HookPayloadError(409);
    const refusal = reportRefusal(team, report.report) ?? host.readRefusal(report.report);
    if (typeof refusal === "string") throw new HookPayloadError(409, refusal);
    const rejected = refusal ?? planCredentialRefusal(report.report);
    host.record(rejected ? { ...report, report: rejected, refusedPlanDigest: digest } : report, { requestId: report.requestId, digest });
  };
}
