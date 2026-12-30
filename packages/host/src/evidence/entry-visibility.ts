import { createHash } from "node:crypto";
import { privateSearchAuthors, type SearchAuthor } from "../team-search-visibility.js";
import type { TeamRun } from "../team-types.js";
import { canonicalJson } from "./crypto.js";

export type EntryVisibilityViewer =
  | { kind: "member"; memberId: string }
  | { kind: "paired-client"; role: "owner" | "controller" | "viewer"; includePrivateSearch?: boolean }
  | { kind: "feed-projector" }
  | { kind: "mission-projection" }
  | { kind: "settle-supersedes"; posterMemberId: string; posterRevision: number };

export type NormalizedSearchAuthor = {
  memberId: string;
  revision: number | null;
};

export type EntrySqlPredicate = {
  sql: string;
  params: (string | number)[];
};

export type EntryVisibilityRow = {
  scope: string;
  state: string;
  kind: string;
  revision: number;
  authorMemberId: string | null;
};

export type EntryVisibilityPolicy = {
  readonly viewer: EntryVisibilityViewer;
  readonly privateAuthors: readonly NormalizedSearchAuthor[];
  readonly includeWithdrawn: boolean;
  readonly requireRunScope: boolean;
  readonly visibilityGeneration: string;
  sqlFilter(prefix?: string, options?: { includeWithdrawn?: boolean }): EntrySqlPredicate;
  rowVisible(row: EntryVisibilityRow): boolean;
};

const VALID_PREFIX = /^(?:[A-Za-z_][A-Za-z0-9_]*\.)?$/;

function assertPrefix(prefix: string): string {
  if (!VALID_PREFIX.test(prefix)) throw new TypeError("Invalid SQL column prefix");
  return prefix;
}

export function normalizeSearchAuthors(authors: readonly SearchAuthor[]): readonly NormalizedSearchAuthor[] {
  const byMember = new Map<string, Set<number> | null>();
  for (const author of authors) {
    const existing = byMember.get(author.memberId);
    if (existing === null) continue;
    if (author.revision === undefined) {
      byMember.set(author.memberId, null);
      continue;
    }
    const set = existing ?? new Set<number>();
    set.add(author.revision);
    byMember.set(author.memberId, set);
  }
  const normalized: NormalizedSearchAuthor[] = [];
  const memberIds = [...byMember.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const memberId of memberIds) {
    const revisions = byMember.get(memberId);
    if (revisions === null || revisions === undefined) {
      normalized.push({ memberId, revision: null });
      continue;
    }
    for (const revision of [...revisions].sort((a, b) => a - b)) {
      normalized.push({ memberId, revision });
    }
  }
  return normalized;
}

function isOwnerAll(viewer: EntryVisibilityViewer): boolean {
  return viewer.kind === "paired-client" && viewer.role === "owner" && viewer.includePrivateSearch === true;
}

function matchesPrivateAuthor(
  privateAuthors: readonly NormalizedSearchAuthor[],
  authorMemberId: string | null,
  revision: number,
): boolean {
  if (authorMemberId === null) return false;
  return privateAuthors.some(
    author => author.memberId === authorMemberId && (author.revision === null || author.revision === revision),
  );
}

function visibilityGenerationOf(
  viewer: EntryVisibilityViewer,
  includeWithdrawn: boolean,
  requireRunScope: boolean,
  privateAuthors: readonly NormalizedSearchAuthor[],
): string {
  const mode = isOwnerAll(viewer) ? "owner-all" : viewer.kind;
  const payload = viewer.kind === "member"
    ? { mode, memberId: viewer.memberId, includeWithdrawn, requireRunScope, privateAuthors }
    : viewer.kind === "settle-supersedes"
      ? {
          mode,
          posterMemberId: viewer.posterMemberId,
          posterRevision: viewer.posterRevision,
          includeWithdrawn,
          requireRunScope,
          privateAuthors,
        }
      : { mode, includeWithdrawn, requireRunScope, privateAuthors };
  const digest = createHash("sha256").update(canonicalJson(payload), "utf8").digest("hex");
  return `vis1:${digest}`;
}

export function buildEntryVisibility(run: TeamRun, viewer: EntryVisibilityViewer): EntryVisibilityPolicy {
  return buildEntryVisibilityFromAuthors(privateSearchAuthors(run), viewer);
}

export function buildEntryVisibilityFromAuthors(
  authors: readonly SearchAuthor[],
  viewer: EntryVisibilityViewer,
): EntryVisibilityPolicy {
  const privateAuthors = normalizeSearchAuthors(authors);
  const ownerAll = isOwnerAll(viewer);
  const includeWithdrawn = viewer.kind === "paired-client" || viewer.kind === "mission-projection";
  const requireRunScope = viewer.kind !== "paired-client";
  const visibilityGeneration = visibilityGenerationOf(viewer, includeWithdrawn, requireRunScope, privateAuthors);
  const settlePosterPrivate = viewer.kind === "settle-supersedes"
    && matchesPrivateAuthor(privateAuthors, viewer.posterMemberId, viewer.posterRevision);

  const sqlFilter = (prefix = "", options?: { includeWithdrawn?: boolean }): EntrySqlPredicate => {
    const p = assertPrefix(prefix);
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    const keepWithdrawn = options?.includeWithdrawn ?? includeWithdrawn;
    if (requireRunScope) clauses.push(`${p}scope='run'`);
    if (!keepWithdrawn) clauses.push(`${p}state!='withdrawn'`);
    if (viewer.kind === "settle-supersedes" && settlePosterPrivate) {
      clauses.push(`${p}author_member_id=?`, `${p}revision=?`);
      params.push(viewer.posterMemberId, viewer.posterRevision);
    } else if (!ownerAll && privateAuthors.length > 0) {
      const hiddenClauses: string[] = [];
      for (const author of privateAuthors) {
        if (author.revision === null) {
          hiddenClauses.push(`(${p}author_member_id=?)`);
          params.push(author.memberId);
        } else if (viewer.kind === "member" && author.memberId === viewer.memberId) {
          hiddenClauses.push(`(${p}author_member_id=? AND ${p}revision=? AND ${p}kind='report')`);
          params.push(author.memberId, author.revision);
        } else {
          hiddenClauses.push(`(${p}author_member_id=? AND ${p}revision=?)`);
          params.push(author.memberId, author.revision);
        }
      }
      clauses.push(`(${p}author_member_id IS NULL OR NOT (${hiddenClauses.join(" OR ")}))`);
    }
    return {
      sql: clauses.length > 0 ? ` AND ${clauses.join(" AND ")}` : "",
      params,
    };
  };

  const rowVisible = (row: EntryVisibilityRow): boolean => {
    if (requireRunScope && row.scope !== "run") return false;
    if (!includeWithdrawn && row.state === "withdrawn") return false;
    if (ownerAll) return true;
    if (viewer.kind === "settle-supersedes" && settlePosterPrivate) {
      return row.authorMemberId === viewer.posterMemberId && row.revision === viewer.posterRevision;
    }
    if (viewer.kind === "member") {
      if (row.authorMemberId === null) return true;
      const blocked = privateAuthors.some(author => {
        if (row.authorMemberId !== author.memberId) return false;
        if (author.revision === null) return true;
        if (row.revision !== author.revision) return false;
        return author.memberId === viewer.memberId ? row.kind === "report" : true;
      });
      return !blocked;
    }
    return !matchesPrivateAuthor(privateAuthors, row.authorMemberId, row.revision);
  };

  return {
    viewer,
    privateAuthors,
    includeWithdrawn,
    requireRunScope,
    visibilityGeneration,
    sqlFilter,
    rowVisible,
  };
}
