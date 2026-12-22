import type { OutcomeRow } from "./outcome-store.js";
import { exclusionOf, type Exclusion, type Level, type Levels } from "./outcome-rules.js";

export type Source = "production" | "duel" | "replay" | "legacy" | "search" | "search-pending" | "relay";
export const SOURCES: readonly Source[] = ["production", "duel", "replay", "legacy", "search", "search-pending", "relay"];
export type CellUse = "display" | "decision";
export type CellDimension = "project" | "profile" | "area" | "kind" | "risk";
export type CellQuery = {
  use: CellUse;
  sources: Source[];
  by: CellDimension[];
  role: "implementer" | "scout";
  projectId?: string;
  days?: number;
};
export type LevelCount = { yes: number; no: number; unknown: number; rate: number | null; interval: [number, number] | null };
export type ScoutFindingsCell = { cited: LevelCount; used: LevelCount; rating: { mean: number; n: number } | null };
export type Spread = { n: number; median: number; iqr: [number, number] };
export type ExclusionCounts = { limit: number; owner: number; host: number; duel: number; search?: number };
export type Cell = {
  key: Record<string, string>; sources: Source[]; from: string | null; to: string | null;
  attempts: number; open: number; excluded: ExclusionCounts;
  withheld: { backfilled: number; gap: number; unfrozen: number; treatment?: number };
  flagged: { backfilled: number; gap: number; "empty-result": number; "same-model-review": number; "scan-gap": number };
  levels: { integrated: LevelCount; accepted: LevelCount; firstPass: LevelCount; held: LevelCount };
  completed?: LevelCount;
  findings?: ScoutFindingsCell;
  tokens: Spread | null; spentUsd: Spread | null; listUsd: Spread | null; minutes: Spread | null;
  ownerRating: { mean: number; n: number } | null; enough: boolean;
};
export type SessionCost = { usd: number; tokens: number; complete: boolean; listUsd?: number };
export type CostLookup = (sessionId: string) => SessionCost | undefined;
export type RowUse = { kind: "open" } | { kind: "excluded"; exclusion: Exclusion }
  | { kind: "withheld"; reason: "backfilled" | "gap" | "unfrozen" | "treatment" } | { kind: "counted"; levels: Levels; completed: boolean };
export type CellRefusal = "no-sources" | "legacy-in-decision" | "decision-without-profile";
export class CellQueryRefused extends Error {
  constructor(readonly code: CellRefusal) {
    super(code);
    this.name = "CellQueryRefused";
  }
}
export const MIN_COUNTED_ROWS = 10;

export function checkCellQuery(query: CellQuery): void {
  if (query.sources.length === 0) throw new CellQueryRefused("no-sources");
  if (query.use === "decision" && query.sources.includes("legacy")) throw new CellQueryRefused("legacy-in-decision");
  if (query.use === "decision" && !query.by.includes("profile")) throw new CellQueryRefused("decision-without-profile");
}

export function rowUse(
  row: Pick<OutcomeRow, "source" | "flags" | "disposition" | "exclusion" | "frozenAt" | "integrated" | "accepted" | "firstPass" | "held">,
  use: CellUse,
): RowUse {
  const decision = use === "decision";
  if (decision && (row.source === "search" || row.source === "search-pending" || row.source === "relay")) return { kind: "withheld", reason: "treatment" };
  if (decision && row.flags.includes("backfilled")) return { kind: "withheld", reason: "backfilled" };
  if (decision && row.flags.includes("gap")) return { kind: "withheld", reason: "gap" };
  if (row.disposition === "open") return { kind: "open" };
  const exclusion = row.exclusion ?? exclusionOf(row.disposition);
  if (exclusion !== undefined) return { kind: "excluded", exclusion };
  if (decision && row.disposition === "integrated" && row.frozenAt === null) return { kind: "withheld", reason: "unfrozen" };
  const stored: Levels = { integrated: row.integrated, accepted: row.accepted, firstPass: row.firstPass, held: row.held };
  const levels: Levels = decision && row.flags.includes("same-model-review")
    ? { integrated: row.integrated, accepted: null, firstPass: null, held: null }
    : stored;
  return { kind: "counted", levels, completed: row.disposition === "completed" };
}

export function wilsonInterval(successes: number, attempts: number): [number, number] | null {
  if (!attempts) return null;
  const z = 1.959963984540054, p = successes / attempts, z2 = z * z, denominator = 1 + z2 / attempts;
  const center = (p + z2 / (2 * attempts)) / denominator;
  const margin = z * Math.sqrt((p * (1 - p) + z2 / (4 * attempts)) / attempts) / denominator;
  return [Math.max(0, center - margin), Math.min(1, center + margin)];
}

function quantile(sorted: readonly number[], p: number): number {
  const position = (sorted.length - 1) * p;
  const low = Math.floor(position), high = Math.ceil(position);
  return sorted[low]! + (position - low) * (sorted[high]! - sorted[low]!);
}

function sortedNumbers(values: readonly number[]): number[] {
  return [...values].sort((a, b) => a - b);
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return quantile(sortedNumbers(values), 0.5);
}

export function spread(values: readonly number[]): Spread | null {
  if (values.length === 0) return null;
  const sorted = sortedNumbers(values);
  return { n: sorted.length, median: quantile(sorted, 0.5), iqr: [quantile(sorted, 0.25), quantile(sorted, 0.75)] };
}

export function levelCount(values: readonly Level[]): LevelCount {
  const yes = values.filter(value => value === 1).length;
  const no = values.filter(value => value === 0).length;
  const unknown = values.filter(value => value === null).length;
  const decided = yes + no;
  return { yes, no, unknown, rate: decided === 0 ? null : yes / decided, interval: wilsonInterval(yes, decided) };
}

export function isMetered(provider: string): boolean {
  return provider === "opencode";
}

export function completeCost(row: OutcomeRow, cost: CostLookup | undefined): SessionCost | undefined {
  if (cost === undefined || !row.sessionId) return undefined;
  const found = cost(row.sessionId);
  return found?.complete ? found : undefined;
}

export function rowMinutes(row: OutcomeRow): number | undefined {
  if (!row.startedAt || !row.endedAt) return undefined;
  const milliseconds = Date.parse(row.endedAt) - Date.parse(row.startedAt);
  if (!Number.isFinite(milliseconds)) return undefined;
  return Math.max(0, milliseconds / 60_000);
}

export function rowTime(row: OutcomeRow): string | null {
  return row.endedAt ?? row.startedAt;
}

export function cellKey(row: OutcomeRow, by: readonly CellDimension[]): Record<string, string> {
  const dimensions = new Set(by);
  const key: Record<string, string> = {};
  if (dimensions.has("project")) key.project = row.payload.projectId;
  if (dimensions.has("profile")) {
    key.profile = row.profileId;
    key.provider = row.provider;
    key.model = row.model;
    if (row.effort !== null) key.effort = row.effort;
    key.epoch = String(row.profileEpoch);
  }
  if (dimensions.has("area")) {
    key.area = row.payload.area;
    key.featureMap = row.payload.featureMap;
  }
  if (dimensions.has("kind")) key.kind = row.kind ?? "none";
  if (dimensions.has("risk")) key.risk = row.risk;
  if (dimensions.has("area") || dimensions.has("kind") || dimensions.has("risk")) key.featureVersion = String(row.featureVersion);
  if (row.source === "replay" || row.source === "legacy") key.source = row.source;
  return key;
}

type CountedRow = { row: OutcomeRow; levels: Levels; completed: boolean };

function summarize(key: Record<string, string>, rows: readonly OutcomeRow[], query: CellQuery, cost: CostLookup | undefined): Cell {
  const counted: CountedRow[] = [];
  let open = 0;
  const excluded: ExclusionCounts = { limit: 0, owner: 0, host: 0, duel: 0 };
  const withheld: Cell["withheld"] = { backfilled: 0, gap: 0, unfrozen: 0 };
  const flagged = { backfilled: 0, gap: 0, "empty-result": 0, "same-model-review": 0, "scan-gap": 0 };
  for (const row of rows) {
    const use = rowUse(row, query.use);
    if (use.kind === "open") open++;
    else if (use.kind === "excluded") excluded[use.exclusion] = (excluded[use.exclusion] ?? 0) + 1;
    else if (use.kind === "withheld") withheld[use.reason] = (withheld[use.reason] ?? 0) + 1;
    else {
      counted.push({ row, levels: use.levels, completed: use.completed });
      for (const flag of row.flags) if (Object.hasOwn(flagged, flag)) flagged[flag]++;
    }
  }

  const scout = query.role === "scout";
  const levelOf = (pick: (levels: Levels) => Level): LevelCount =>
    scout ? levelCount([]) : levelCount(counted.map(item => pick(item.levels)));

  const tokens: number[] = [], usd: number[] = [], listUsd: number[] = [], minutes: number[] = [];
  for (const { row } of counted) {
    const persistedTokens = typeof row.payload.tokens === "number" && Number.isFinite(row.payload.tokens) ? row.payload.tokens : undefined;
    const persistedSpent = isMetered(row.provider) && typeof row.payload.spentUsd === "number" && Number.isFinite(row.payload.spentUsd) ? row.payload.spentUsd : undefined;
    const persistedList = row.payload.costCoverage === "complete" && typeof row.payload.listUsd === "number" && Number.isFinite(row.payload.listUsd) ? row.payload.listUsd : undefined;
    const partialAttempt = row.payload.costCoverage === "partial";
    const raw = !partialAttempt && cost !== undefined && row.sessionId ? cost(row.sessionId) : undefined;
    const found = raw?.complete ? raw : undefined;
    if (persistedTokens !== undefined) tokens.push(persistedTokens);
    else if (found !== undefined) tokens.push(found.tokens);
    if (persistedSpent !== undefined) usd.push(persistedSpent);
    else if (found !== undefined && isMetered(row.provider)) usd.push(found.usd);
    if (persistedList !== undefined) {
      listUsd.push(persistedList);
    } else if (!partialAttempt && raw?.listUsd !== undefined && Number.isFinite(raw.listUsd)) {
      listUsd.push(raw.listUsd);
    }
    const rowMinute = rowMinutes(row);
    if (rowMinute !== undefined) minutes.push(rowMinute);
  }

  const ratings = counted.flatMap(({ row }) => (row.payload.ownerRating ? [row.payload.ownerRating.score] : []));
  const times = rows.map(rowTime).filter((time): time is string => time !== null).sort((a, b) => Date.parse(a) - Date.parse(b));
  const sources = [...new Set(rows.map(row => row.source as Source))].sort();

  const cell: Cell = {
    key,
    sources,
    from: times[0] ?? null,
    to: times.at(-1) ?? null,
    attempts: counted.length,
    open,
    excluded,
    withheld,
    flagged,
    levels: {
      integrated: levelOf(levels => levels.integrated),
      accepted: levelOf(levels => levels.accepted),
      firstPass: levelOf(levels => levels.firstPass),
      held: levelOf(levels => levels.held),
    },
    tokens: spread(tokens),
    spentUsd: spread(usd),
    listUsd: spread(listUsd),
    minutes: spread(minutes),
    ownerRating: ratings.length ? { mean: ratings.reduce((sum, value) => sum + value, 0) / ratings.length, n: ratings.length } : null,
    enough: counted.length >= MIN_COUNTED_ROWS,
  };
  if (scout) {
    cell.completed = levelCount(counted.map(item => (item.completed ? 1 : 0)));
    cell.findings = {
      cited: levelCount(counted.map(({ row }) => row.payload.finding?.cited ?? null)),
      used: query.use === "decision"
        ? levelCount(counted.map(() => null))
        : levelCount(counted.map(({ row }) => row.payload.finding?.used ?? null)),
      rating: cell.ownerRating,
    };
  }
  return cell;
}

function compareKeyValue(left: string, right: string): number {
  const numeric = /^\d+$/;
  if (numeric.test(left) && numeric.test(right)) return Number(left) - Number(right);
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareCells(left: Cell, right: Cell): number {
  const leftEntries = Object.entries(left.key), rightEntries = Object.entries(right.key);
  for (let index = 0; index < Math.min(leftEntries.length, rightEntries.length); index++) {
    const [leftName, leftValue] = leftEntries[index]!, [rightName, rightValue] = rightEntries[index]!;
    if (leftName !== rightName) return leftName < rightName ? -1 : 1;
    const order = compareKeyValue(leftValue, rightValue);
    if (order !== 0) return order;
  }
  return leftEntries.length - rightEntries.length;
}

export function buildCells(rows: readonly OutcomeRow[], query: CellQuery, cost?: CostLookup): Cell[] {
  checkCellQuery(query);
  const by = [...new Set(query.by)];
  const groups = new Map<string, { key: Record<string, string>; rows: OutcomeRow[] }>();
  for (const row of rows) {
    if (row.role !== query.role || !query.sources.includes(row.source as Source)) continue;
    const key = cellKey(row, by);
    const id = JSON.stringify(Object.entries(key));
    const group = groups.get(id) ?? { key, rows: [] };
    group.rows.push(row);
    groups.set(id, group);
  }
  return [...groups.values()].map(group => summarize(group.key, group.rows, query, cost)).sort(compareCells);
}
