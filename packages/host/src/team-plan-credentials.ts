import { credentialClass } from "./sprites/guest-credentials.js";
import type { ConsumerHost } from "./team-consumer.js";
import { plannerCorrectionFeedback } from "./team-planning.js";
import type { TeamMember, TeamReport } from "./team-types.js";
import { TeamError } from "./team-workspace.js";
import type { Stored } from "./teams.js";

type Refusal = Extract<TeamReport, { kind: "plan-credential-refusal" }>;

function scan(value: unknown) {
  return credentialClass({ text: JSON.stringify(value) }) ?? credentialClass({ value });
}

function describe(cls: NonNullable<ReturnType<typeof credentialClass>>): Refusal["credential"] {
  if (cls === "private-key") return "private key header";
  if (cls === "sprite-token") return "Sprite token";
  if (cls === "access-token") return "access token";
  return "credential";
}

function location(value: unknown, field: string): Refusal | undefined {
  if (typeof value === "string") {
    const cls = scan(value);
    if (cls) return { kind: "plan-credential-refusal", field: field.replace(/^tasks\[(\d+)\]\./, "task $1 "), credential: describe(cls) };
  } else if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = location(item, `${field}[${index + 1}]`);
      if (found) return found;
    }
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      const found = location(item, field ? `${field}.${key}` : key);
      if (found) return found;
    }
  }
}

export function planCredentialRefusal(report: TeamReport): Refusal | undefined {
  if (report.kind === "plan-credential-refusal") return report;
  if (report.kind !== "plan" || !scan(report)) return;
  return location(report, "") ?? { kind: "plan-credential-refusal", field: "plan", credential: "credential" };
}

export function requestPlanRewrite(
  host: Pick<ConsumerHost, "block" | "event" | "prepareMember" | "save">,
  stored: Stored, member: TeamMember, refusal: Refusal,
) {
  const { run } = stored;
  delete member.report;
  if (run.credentialCorrections?.includes(run.revision)) {
    host.block(stored, new TeamError(409, "plan-credentials", "The plan was returned once for a rewrite and still contained credential-shaped text."));
    return;
  }
  run.credentialCorrections = [...(run.credentialCorrections ?? []), run.revision];
  host.event(stored, "The host returned the plan to the project manager to remove credential-shaped text.");
  const message = `Rewrite the plan. The host flagged ${refusal.field} (${refusal.credential}). Describe credential-shaped test data in words and build it at run time.`;
  host.prepareMember(stored, "project-manager", undefined, plannerCorrectionFeedback(run, message));
  host.save(stored);
}
