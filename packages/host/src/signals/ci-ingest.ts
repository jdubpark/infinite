import { isDeepStrictEqual } from "node:util";
import type { EvidenceStore } from "../evidence/store.js";
import type { EvidenceDb } from "../evidence/types.js";
import type { AppliedScan } from "../outcome-scan.js";
import type { ProjectSource } from "../team-types.js";
import { ciSignalsSchema, type CiCheck, type CiHost, type CiSettings } from "./ci-config.js";
import {
  attemptKey, CiProducers, invalid, notEnrolled, parseReport, resetSchema, unavailable,
  type AttemptDecision, type CiReport, type CiResponse, type ReportInput,
} from "./ci-report.js";
import { CiStore, type CiBase } from "./ci-store.js";
import { lookupSignal, type RecordResult, type SignalService } from "./service.js";

type Options = {
  config: CiHost;
  source: (projectId: string) => ProjectSource | undefined;
  store: EvidenceStore;
  signals: Pick<SignalService, "recordAll">;
  now?: () => number;
};

function resultOf(result: RecordResult): CiResponse {
  if ("signal" in result) return { status: 200, body: { outcome: result.recorded ? "recorded" : "duplicate", signalId: result.signal.id } };
  if (result.failure === "full") return { status: 503, body: { code: "signal-inbox-full" } };
  if (result.failure === "gone") return { status: 410, body: { code: "signal-gone" } };
  return unavailable;
}

function match(checks: CiCheck[], input: CiCheck) {
  return checks.find(check => check.workflow === input.workflow && check.checkName === input.checkName);
}

const deniedCheck = { status: 403, body: { code: "check-not-allowed" } } as const;

export class CiSignalIngest {
  private readonly now: () => number;
  private readonly source: Options["source"];
  private readonly signals: Options["signals"];
  private readonly trust: "separate-identity" | "same-identity-allowed" | "same-identity-refused";
  private readonly settings: CiSettings;
  private readonly state: CiStore;
  private readonly producers: CiProducers;

  constructor({ config, source, store, signals, now = Date.now }: Options) {
    this.now = now;
    this.source = source;
    this.signals = signals;
    this.settings = ciSignalsSchema.parse(config.ciSignals);
    this.trust = config.teams?.commandPrefix ? "separate-identity"
      : this.settings.allowSameIdentity ? "same-identity-allowed" : "same-identity-refused";
    const checks = this.settings.projects.flatMap(project => {
      const base = this.base(project.projectId);
      if (!base || !config.projects.some(item => item.id === project.projectId))
        throw new Error("Each CI signal project must name a configured GitHub project.");
      return project.checks.map(check => ({ ...base, ...check }));
    });
    this.producers = new CiProducers(config, this.settings);
    this.state = new CiStore(store, checks, this.settings.maxConsecutive, now);
  }

  private base(projectId: string): CiBase | undefined {
    try {
      const source = this.source(projectId);
      if (source?.mode === "github") return { projectId, repository: source.repository, ref: "refs/heads/" + source.baseBranch };
    } catch { return; }
  }

  observe(scan: AppliedScan) {
    if (!this.settings.projects.some(project => project.projectId === scan.projectId)) return;
    this.state.observe(scan);
  }

  report(input: ReportInput): CiResponse {
    const now = this.now();
    const auth = "raw" in input ? this.producers.authenticate(input, now) : undefined;
    if (auth && "status" in auth) return auth;
    const report = parseReport(input);
    if (!report) return invalid;
    const project = this.settings.projects.find(item => item.projectId === report.projectId);
    if (!project) return notEnrolled;
    const producer = "raw" in input ? input.producer : "owner";
    if (auth) {
      const enrolled = project.producers.find(item => item.id === producer);
      if (!enrolled || !auth.projects.has(project.projectId)) return notEnrolled;
      if (enrolled.enrollmentSha256 !== report.enrollmentSha256) return { status: 403, body: { code: "enrollment-mismatch" } };
    }
    const base = this.base(project.projectId);
    if (!base) return notEnrolled;
    if (base.repository !== report.repository) return { status: 403, body: { code: "repository-mismatch" } };
    if (base.ref !== report.ref) return { status: 403, body: { code: "ref-not-base" } };
    const check = match(project.checks, report);
    if (!check) return deniedCheck;
    if (this.trust === "same-identity-refused") return { status: 403, body: { code: "same-identity" } };
    const at = new Date(now).toISOString();
    let result: CiResponse | { prior: AttemptDecision };
    try {
      if (report.conclusion !== "failure" && report.conclusion !== "success")
        result = { status: 200, body: { outcome: "ignored", reason: "not-terminal-failure" } };
      else if (!this.state.ready()) return unavailable;
      else result = this.process(report, producer, base, check, now, at);
    } catch { result = unavailable; }
    if ("prior" in result) return { status: 200, body: result.prior };
    if (this.state.ready() && !("outcome" in result.body && result.body.outcome === "recorded"))
      this.state.audit(report, producer, at, result);
    return result;
  }

  private process(report: CiReport, producer: string, base: CiBase, check: CiCheck, now: number, at: string): CiResponse | { prior: AttemptDecision } {
    const store = this.state.store;
    this.state.recover(base);
    const currency = store.read(db => this.state.currency(db, report));
    if (currency === "unknown") return { status: 409, body: { code: "revision-unknown", retryAfterSeconds: 60 } };
    const key = attemptKey(report, producer);
    const input = { projectId: base.projectId, kind: "ci-failure" as const, key,
      commit: report.headSha, branch: base.ref.slice("refs/heads/".length), workflow: check.workflow, checkName: check.checkName };
    if (report.conclusion === "failure") {
      const known = store.read(db => lookupSignal(db, input).previous);
      if (known) return resultOf(known);
    }
    const prior = store.read(db => this.state.attempt(db, report, key));
    if (prior) return { prior };
    if (currency === "superseded") return this.state.decide(report, key, at, { outcome: "ignored", reason: "superseded" });
    if (report.conclusion === "success") return this.state.decide(report, key, at, { outcome: "cleared" });
    const limited = store.read(db => this.limit(db, report, now));
    if (limited) return "status" in limited ? limited : this.state.decide(report, key, at, limited);
    let attribution: ReturnType<CiStore["attribution"]>;
    try { attribution = store.read(db => this.state.attribution(db, report)); }
    catch { return { status: 503, body: { code: "attribution-unavailable" } }; }
    const [result] = this.signals.recordAll([{ ...input, ...attribution }], {
      within: (tx, [insert]) => {
        if (!insert.recorded) return;
        if (this.state.currency(tx, report) !== "current" || this.state.attempt(tx, report, key)
          || this.limit(tx, report, now) || !isDeepStrictEqual(this.state.attribution(tx, report), attribution))
          throw new Error("CI evidence changed before recording");
        this.state.record(tx, report, producer, insert.signal.id, insert.signal.at, this.settings.maxConsecutive);
      },
    });
    return resultOf(result);
  }

  private limit(db: EvidenceDb, report: CiReport, now: number): AttemptDecision | Extract<CiResponse, { status: 429 }> | undefined {
    if (this.state.revision(db, report)) return { outcome: "suppressed", reason: "revision-recorded" };
    const row = this.state.check(db, report);
    if (!row) return;
    if (row.held_at || row.streak >= this.settings.maxConsecutive)
      return { outcome: "suppressed", reason: "streak-limit" };
    if (!row.last_recorded_at) return;
    const remaining = Date.parse(row.last_recorded_at) + this.settings.minGapMinutes * 60_000 - now;
    if (remaining > 0) return { status: 429, body: { code: "cooldown", retryAfterSeconds: Math.ceil(remaining / 1000) } };
  }

  reset(projectId: string, input: unknown): CiResponse {
    const parsed = resetSchema.safeParse(input);
    if (!parsed.success) return invalid;
    const project = this.settings.projects.find(item => item.projectId === projectId);
    const base = this.base(projectId);
    if (!project || !base) return notEnrolled;
    const check = match(project.checks, parsed.data);
    if (!check) return deniedCheck;
    if (!this.state.ready()) return unavailable;
    return this.state.reset({ ...base, ...check }, new Date(this.now()).toISOString(), parsed.data.requestId);
  }

  view(projectId: string) {
    const project = this.settings.projects.find(item => item.projectId === projectId);
    const base = this.base(projectId);
    if (!project || !base) return { enabled: false, trust: this.trust, producers: [], checks: [], recent: [] };
    if (!this.state.ready()) return;
    try {
      return { enabled: true, trust: this.trust, producers: project.producers.map(({ id }) => this.producers.status(projectId, id)),
        ...this.state.view(base, project.checks) };
    } catch { return; }
  }

  sweep() {
    this.state.sweep(this.now());
  }
}
