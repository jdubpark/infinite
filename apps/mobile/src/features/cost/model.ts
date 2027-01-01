export type Money = { usd: number; unpriced: number };
export type Balance = { amount: number; currency: string; asOf: string; stale: boolean } | null;
export type AccountView = { id: string; kind: "metered" | "subscription"; month?: Money; planUsd?: number; planSource?: "config" | "owner"; balance: Balance };
export type UsageOverview = { month: { start: string; end: string; spent: Money; previous: Money; plansUsd: number; unmeasuredSessions: number }; accounts: AccountView[] };
export type DailyPoint = { date: string; usd: number; byAccount: Record<string, number> };
export type DailySeries = { tz: string; accounts: string[]; days: DailyPoint[] };
export type ProjectCostRow = { id: string; name: string; total: Money; month: Money; spark: number[]; unmeasured?: number };
export type ProjectsList = { projects: ProjectCostRow[] };
export type ProjectCost = {
  id: string; name: string; total: Money; unmeasured?: number;
  byKind: { goals: number; teams: number; sessions: number; briefings: number };
  goals: { id: string; title: string; total: Money; tasks: number }[];
  teams: { id: string; title: string; goalId?: string; total: Money }[];
  sessions: { id: string; title: string; total: Money }[];
  briefings: { total: Money; runs: number; unmeasured: number };
};
export type RubricScore = { score: 1 | 2 | 3 | 4 | 5; why: string };
export type Rubric = { version: 1; correctness: RubricScore; cleanliness: RubricScore; extensibility: RubricScore; docs: RubricScore; reviewerProfileId: string };
export type TaskUsage = { usd: number; unpriced: number; tokens: number; attempts: number; profiles: string[] };
export type OwnerRating = { score: 1 | 2 | 3 | 4 | 5; note?: string; at: string };
export type ModelRow = {
  profileId: string; label: string; provider: string; role: string; metered: boolean;
  attempts: number; integrated: number; rate: number; rateInterval: [number, number] | null;
  medianUsd: number | null; medianTokens: number | null; usdPerMTok: number | null;
  medianMinutes: number | null; meanReviewRounds: number | null;
  rubric: { correctness: number; cleanliness: number; extensibility: number; docs: number; n: number } | null;
  owner: { mean: number; n: number } | null; enough: boolean;
};
export type Suggestion = { text: string; profileId: string; comparedTo: string; role: string; n: [number, number] };
export type ModelsScorecard = { rubricVersion: 1; minAttempts: number; rows: ModelRow[]; suggestions: Suggestion[] };

export function deviceTz(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
}

export function usd(value: number, opts?: { compact?: boolean }): string {
  if (value > 0 && value < 0.01) return "<$0.01";
  if (opts?.compact && value >= 1000) return `$${(value / 1000).toLocaleString([], { maximumFractionDigits: 1 })}K`;
  if (opts?.compact && value >= 100) return `$${Math.round(value).toLocaleString()}`;
  return `$${value.toLocaleString([], { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function money(value: Money & { unmeasured?: number }) {
  const unmeasured = value.unmeasured ?? 0;
  const none = value.usd === 0 && value.unpriced === 0 && unmeasured > 0;
  return { text: none ? "—" : usd(value.usd), atLeast: !none && (value.unpriced > 0 || (unmeasured > 0 && value.usd > 0)), none };
}

export function delta(current: Money, previous: Money): { text: string; direction: "up" | "down" | "flat" } | null {
  if (previous.usd === 0) return null;
  const change = current.usd - previous.usd;
  if (Math.abs(change) < 0.01 || Math.abs(change / previous.usd) < 0.005) return { text: "no change", direction: "flat" };
  const direction = change > 0 ? "up" : "down";
  const amount = previous.usd >= 1 ? `${Math.round(Math.abs(change / previous.usd) * 100)}%` : usd(Math.abs(change));
  return { text: `${change > 0 ? "+" : "−"}${amount}`, direction };
}

export const PLAN_USD_MAX = 100000;
export function parsePlanUsd(text: string): { ok: true; value: number } | { ok: false; error: string } {
  const stripped = text.trim().replace(/^\$/, "");
  if ((stripped.match(/,/g)?.length ?? 0) > 1 || (stripped.includes(",") && stripped.includes("."))) return { ok: false, error: "One comma or dot for cents" };
  const raw = stripped.replace(",", ".");
  if (!raw) return { ok: false, error: "Enter an amount" };
  if (!/^\d*\.?\d{0,2}$/.test(raw) || !/\d/.test(raw)) return { ok: false, error: "Dollars, up to 2 decimals" };
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > PLAN_USD_MAX) return { ok: false, error: `Must be $0 to $${PLAN_USD_MAX.toLocaleString()}` };
  return { ok: true, value };
}

export function compactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toLocaleString([], { maximumFractionDigits: 1 })}M`;
  if (n >= 1000) return `${(n / 1000).toLocaleString([], { maximumFractionDigits: 1 })}K`;
  return String(n);
}

function localDate(date: string) {
  const [year, month, day] = date.slice(0, 10).split("-").map(Number);
  return new Date(year!, (month ?? 1) - 1, day ?? 1);
}
export function monthName(start: string): string { return localDate(start).toLocaleDateString([], { month: "long" }); }
export function shortDay(date: string): string { return localDate(date).toLocaleDateString([], { month: "short", day: "numeric" }); }

export const ACCOUNT_PALETTE = ["#3987E5", "#C98500", "#9085E9", "#199E70", "#D95926"] as const;
export const OTHER_COLOR = "#8f978f";
const KNOWN_COLORS: Record<string, string> = { deepseek: "#3987E5", meta: "#C98500", claude: "#9085E9", codex: "#199E70" };
export function accountColors(accounts: string[]): Record<string, string> {
  const taken = new Set(accounts.map(account => KNOWN_COLORS[account]).filter(Boolean));
  const free = ACCOUNT_PALETTE.filter(color => !taken.has(color));
  const colors: Record<string, string> = {};
  for (const account of [...accounts].sort()) colors[account] = KNOWN_COLORS[account] ?? free.shift() ?? OTHER_COLOR;
  return colors;
}

export const ACCOUNT_NAMES: Record<string, string> = { deepseek: "DeepSeek", meta: "Meta", claude: "Claude", codex: "Codex" };
export function accountName(id: string): string { return ACCOUNT_NAMES[id] ?? id.charAt(0).toUpperCase() + id.slice(1); }
export const ROLE_OPTIONS = ["implementer", "reviewer", "coordinator"] as const;
export const ROLE_LABELS: Record<(typeof ROLE_OPTIONS)[number], string> = { implementer: "Implementer", reviewer: "Reviewer", coordinator: "Coordinator" };
export function rubricMean(r: ModelRow["rubric"]): number | null {
  return r ? (r.correctness + r.cleanliness + r.extensibility + r.docs) / 4 : null;
}

export type RatingRequest = { requestId: string; score: OwnerRating["score"]; expectedRevision?: number };

export type RatingTask = { id: string; revision?: unknown; ownerRating?: OwnerRating };
export type RatingTarget = { key: string; id: string; revision: number; baseline: string };

export function ratingTarget(machine: string, teamId: string, task: RatingTask): RatingTarget | null {
  const { id, revision } = task;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) return null;
  const baseline = JSON.stringify([task.ownerRating?.score, task.ownerRating?.at]);
  return { key: JSON.stringify([machine, teamId, id, revision]), id, revision, baseline };
}

export function ratingRequest(previous: { request: RatingRequest; baseline: string | null; refused?: boolean } | undefined, baseline: string, expectedRevision: number | undefined, score: OwnerRating["score"], createId: () => string): RatingRequest {
  if (previous?.baseline === baseline && previous.request.score === score && !previous.refused) return previous.request;
  return { requestId: createId(), score, ...(expectedRevision === undefined ? {} : { expectedRevision }) };
}

export function ratingRefused(failure: unknown, retry: boolean): boolean {
  if (!failure || typeof failure !== "object" || !("status" in failure) || typeof failure.status !== "number") return false;
  return failure.status >= 400 && failure.status < 500 && (!retry || ("code" in failure && failure.code === "task-revision-required"));
}

export function ratingConfirmed(target: RatingTarget, request: RatingRequest, receipt: unknown): boolean {
  if (!receipt || typeof receipt !== "object" || !("id" in receipt) || receipt.id !== target.id ||
      !("revision" in receipt) || receipt.revision !== target.revision || !("ownerRating" in receipt)) return false;
  const rating = receipt.ownerRating;
  return rating !== null && typeof rating === "object" && "score" in rating && rating.score === request.score;
}

export const RATING_UNAVAILABLE = "Task ratings from the phone are not available on this host yet.";

export function ratingFailure(failure: unknown): string {
  if (failure && typeof failure === "object") {
    if ("status" in failure && "code" in failure &&
        ((failure.status === 403 && failure.code === "remote-endpoint-denied") ||
         (failure.status === 404 && failure.code === "route-not-found"))) return RATING_UNAVAILABLE;
    if ("message" in failure && typeof failure.message === "string" && failure.message.trim()) return failure.message;
  }
  return "The host did not confirm your rating. Choose the same score to retry.";
}
