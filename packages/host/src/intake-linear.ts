import { z } from "zod";
import { AuthorityFenceError } from "./authority/types.js";
import type { LinearService } from "./linear.js";
import type { IntakeThread } from "./intake-types.js";

export interface IntakeLinearPermit {
  readonly signal?: AbortSignal;
  assertLive?(): void;
  revalidate?(): void | Promise<void>;
  release(): void;
}

function normalizeLinearPermit(
  value: IntakeLinearPermit | (() => void) | void,
): IntakeLinearPermit | undefined {
  if (!value) return undefined;
  if (typeof value === "function") return { release: value };
  return value;
}

function combineSignals(left?: AbortSignal, right?: AbortSignal): AbortSignal | undefined {
  if (left && right) return AbortSignal.any([left, right]);
  return left ?? right;
}

export interface IntakeIssue {
  id: string; identifier: string; url: string; title: string; description: string;
  createdAt: string; updatedAt: string; archivedAt: string | null;
  teamId: string; stateType: string; labels: string[]; creatorId?: string; thread?: IntakeThread;
}

const issueFields = "id identifier url title description createdAt updatedAt archivedAt team { id } state { type } labels(first: 50) { nodes { name } } creator { id } attachments(first: 50) { nodes { url } }";
const issueNode = z.object({
  id: z.uuid(), identifier: z.string().min(1).max(100), url: z.url().max(2048), title: z.string().min(1).max(512),
  description: z.string().max(64000).nullable(), createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(), archivedAt: z.iso.datetime().nullable(),
  team: z.object({ id: z.uuid() }), state: z.object({ type: z.string().min(1).max(40) }),
  labels: z.object({ nodes: z.array(z.object({ name: z.string().max(200) })).max(50) }),
});
const comment = z.object({ id: z.uuid(), body: z.string().max(64000), issue: z.object({ id: z.uuid() }) });
export class MissingLabelError extends Error {
  constructor() { super("The intake label does not exist in Linear."); this.name = "MissingLabelError"; }
}
const candidatePage = 40, candidatePages = 50, statePage = 40;

export function parseSlackThreadLink(url: string): IntakeThread | undefined {
  let link: URL;
  try { link = new URL(url); } catch { return undefined; }
  const host = link.hostname;
  if (link.protocol !== "https:" || !(host === "slack.com" || host.endsWith(".slack.com"))) return undefined;
  const match = /^\/archives\/([CDG][A-Z0-9]{2,20})\/p(\d{16})$/.exec(link.pathname);
  if (!match) return undefined;
  const replyTs = link.searchParams.get("thread_ts");
  if (replyTs !== null) return /^\d{10}\.\d{6}$/.test(replyTs) ? { channelId: match[1], threadTs: replyTs } : undefined;
  return { channelId: match[1], threadTs: `${match[2].slice(0, 10)}.${match[2].slice(10)}` };
}

export function issueFacts(node: unknown): IntakeIssue {
  const parsed = issueNode.parse(node);
  const { creator, attachments } = z.object({
    creator: z.object({ id: z.uuid() }).nullable().optional(),
    attachments: z.object({ nodes: z.array(z.object({ url: z.string().max(4096) })).max(50) }),
  }).parse(node);
  const thread = attachments.nodes.map(attachment => parseSlackThreadLink(attachment.url)).find((value): value is IntakeThread => value !== undefined);
  return {
    id: parsed.id, identifier: parsed.identifier, url: parsed.url, title: parsed.title, description: parsed.description ?? "",
    createdAt: parsed.createdAt, updatedAt: parsed.updatedAt, archivedAt: parsed.archivedAt,
    teamId: parsed.team.id, stateType: parsed.state.type, labels: parsed.labels.nodes.map(label => label.name),
    ...(creator ? { creatorId: creator.id } : {}),
    ...(thread ? { thread } : {}),
  };
}

const facts = (nodes: unknown[]) => nodes.flatMap(node => { try { return [issueFacts(node)]; } catch { return []; } });

export class IntakeLinear {
  constructor(private readonly linear: Pick<LinearService, "request">) {}

  async candidates(filter: { teamIds: string[]; label: string; createdAfter: string }): Promise<{ issues: IntakeIssue[]; capped: boolean }> {
    const variables = {
      filter: { team: { id: { in: filter.teamIds } }, labels: { some: { name: { eqIgnoreCase: filter.label } } }, createdAt: { gt: filter.createdAfter },
        state: { type: { nin: ["completed", "canceled"] } } },
      first: candidatePage,
    };
    const page = z.object({ issues: z.object({
      nodes: z.array(z.unknown()).max(candidatePage),
      pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().max(1024).nullable() }),
    }) });
    const nodes: unknown[] = [];
    let after: string | undefined;
    for (let read = 0; read < candidatePages; read++) {
      const data = await this.linear.request("InfiniteIntakeCandidates",
        `query InfiniteIntakeCandidates($filter: IssueFilter!, $first: Int!, $after: String) { issues(filter: $filter, first: $first, after: $after) { nodes { ${issueFields} } pageInfo { hasNextPage endCursor } } }`,
        { ...variables, ...(after ? { after } : {}) });
      const { issues } = page.parse(data);
      nodes.push(...issues.nodes);
      if (!issues.pageInfo.hasNextPage) return { issues: facts(nodes), capped: false };
      if (!issues.pageInfo.endCursor || issues.pageInfo.endCursor === after) throw new Error("Linear returned a page without a new cursor.");
      after = issues.pageInfo.endCursor;
    }
    return { issues: facts(nodes), capped: true };
  }

  async states(issueIds: string[], signal?: AbortSignal): Promise<Map<string, IntakeIssue | "deleted">> {
    const result = new Map<string, IntakeIssue | "deleted">();
    for (let index = 0; index < issueIds.length; index += statePage) {
      if (signal?.aborted) throw new AuthorityFenceError("authority-retired", "Linear state read aborted.");
      const chunk = issueIds.slice(index, index + statePage);
      const data = await this.linear.request("InfiniteIntakeIssueStates",
        `query InfiniteIntakeIssueStates($filter: IssueFilter!, $first: Int!) { issues(filter: $filter, includeArchived: true, first: $first) { nodes { ${issueFields} } } }`,
        { filter: { id: { in: chunk } }, first: chunk.length }, signal);
      const nodes = z.object({ issues: z.object({ nodes: z.array(z.unknown()).max(chunk.length) }) }).parse(data).issues.nodes;
      const answered = new Set<string>(), found = new Map<string, IntakeIssue>();
      for (const node of nodes) {
        const id = z.object({ id: z.string() }).safeParse(node).data?.id;
        if (id === undefined || !chunk.includes(id)) continue;
        answered.add(id);
        try { found.set(id, issueFacts(node)); } catch {}
      }
      for (const id of chunk) {
        const facts = found.get(id);
        if (facts) result.set(id, facts);
        else if (!answered.has(id)) result.set(id, "deleted");
      }
    }
    return result;
  }

  async createIssue(
    input: { id: string; teamId: string; title: string; description: string; label: string },
    authorize?: () => void | (() => void) | IntakeLinearPermit | Promise<void | (() => void) | IntakeLinearPermit>,
    signal?: AbortSignal,
  ): Promise<IntakeIssue> {
    const permit = normalizeLinearPermit(await authorize?.());
    const effectiveSignal = combineSignals(signal, permit?.signal);
    try {
      permit?.assertLive?.();
      if (effectiveSignal?.aborted) throw new AuthorityFenceError("authority-retired", "Linear issue creation was cancelled.");
      const labelData = await this.linear.request("InfiniteIntakeLabel",
        "query InfiniteIntakeLabel($filter: IssueLabelFilter!, $first: Int!) { issueLabels(filter: $filter, first: $first) { nodes { id team { id } } } }",
        { filter: { name: { eqIgnoreCase: input.label }, or: [{ team: { id: { eq: input.teamId } } }, { team: { null: true } }] }, first: 50 }, effectiveSignal);
      const labels = z.object({ issueLabels: z.object({ nodes: z.array(z.object({ id: z.uuid(), team: z.object({ id: z.uuid() }).nullable().optional() })).max(50) }) }).parse(labelData).issueLabels.nodes;
      const label = labels.find(item => item.team?.id === input.teamId) ?? labels.find(item => !item.team);
      if (!label) throw new MissingLabelError();
      await permit?.revalidate?.();
      permit?.assertLive?.();
      if (effectiveSignal?.aborted) throw new AuthorityFenceError("authority-retired", "Linear issue creation was cancelled.");
      let failure: unknown;
      try {
        const data = await this.linear.request("InfiniteIntakeIssueCreate",
          `mutation InfiniteIntakeIssueCreate($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { ${issueFields} } } }`,
          { input: { id: input.id, teamId: input.teamId, title: input.title, description: input.description, labelIds: [label.id] } }, effectiveSignal);
        const issue = issueFacts(z.object({ issueCreate: z.object({ success: z.literal(true), issue: z.unknown() }) }).parse(data).issueCreate.issue);
        if (issue.id === input.id) return issue;
        failure = new Error("Linear did not confirm the issue.");
      } catch (error) { failure = error; }
      if (effectiveSignal?.aborted || failure instanceof AuthorityFenceError) throw failure;
      permit?.assertLive?.();
      try {
        const found = (await this.states([input.id], effectiveSignal)).get(input.id);
        if (found && found !== "deleted") return found;
      } catch {}
      throw failure;
    } finally {
      permit?.release();
    }
  }

  async comment(
    issueId: string,
    input: { id: string; body: string },
    signal?: AbortSignal,
    beforeSend?: () => AbortSignal | undefined | Promise<AbortSignal | undefined>,
  ): Promise<void> {
    if (signal?.aborted) throw new AuthorityFenceError("authority-retired", "Linear comment delivery was cancelled.");
    let sent = false;
    let activeSignal = signal;
    const wrappedBeforeSend = beforeSend
      ? async () => {
          const next = await beforeSend();
          if (next) activeSignal = next;
          return next;
        }
      : undefined;
    try {
      const data = await this.linear.request("InfiniteIntakeCommentCreate",
        "mutation InfiniteIntakeCommentCreate($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id body issue { id } } } }",
        { input: { id: input.id, issueId, body: input.body } }, signal, wrappedBeforeSend);
      sent = z.object({ commentCreate: z.object({ success: z.literal(true), comment }) }).parse(data).commentCreate.comment.id === input.id;
    } catch (error) {
      if (signal?.aborted || activeSignal?.aborted || error instanceof AuthorityFenceError) throw error;
      sent = false;
    }
    if (sent) return;
    if (signal?.aborted || activeSignal?.aborted) throw new AuthorityFenceError("authority-retired", "Linear comment confirmation was cancelled.");
    const data = await this.linear.request("InfiniteIntakeComment",
      "query InfiniteIntakeComment($filter: CommentFilter!) { comments(filter: $filter, includeArchived: true, first: 1) { nodes { id body issue { id } } } }",
      { filter: { id: { eq: input.id } } }, activeSignal);
    const found = z.object({ comments: z.object({ nodes: z.array(comment).max(1) }) }).parse(data).comments.nodes;
    if (!found.some(item => item.id === input.id && item.issue.id === issueId)) throw new Error("Linear did not confirm the comment.");
  }
}
