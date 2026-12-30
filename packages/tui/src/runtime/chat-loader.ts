import type { WorkbenchApi } from "../state/types.js";
import type { SessionChatMessageView, SessionDetailData } from "../views/inspector-helpers.js";
import { asNumber, asRecord } from "./runner-helpers.js";

const PAGE = 200;
const PAGES_PER_LOAD = 10;
const KEEP = 200;
const ENOUGH = 20;
const WINDOW_EVENTS = 1_000;
const REACH_EVENTS = 10_000;

type Source = NonNullable<SessionDetailData["messageSource"]>;
type Messages = readonly SessionChatMessageView[];
type Read = { messages: Messages; source?: Source; cursor?: string };
type Page = { messages?: SessionChatMessageView[]; cursor?: string; more?: boolean; source?: Source };

export interface ChatData extends Pick<SessionDetailData, "messages" | "messageSource" | "olderUnread" | "newerUnread"> {
  readonly messages: Messages;
  readonly cursor?: string;
  readonly from: number;
  readonly floor: number;
  readonly cut: boolean;
  readonly earlier?: Read;
}

const merge = (...parts: Messages[]) => [...new Map(parts.flat().map(message => [message.id, message])).values()];

async function readPages(api: WorkbenchApi, path: string, from: Read, budget: { pages: number }, signal: AbortSignal, end?: number) {
  let { messages, source, cursor } = from, more = true;
  while (more && budget.pages > 0) {
    budget.pages -= 1;
    const limit = end === undefined ? PAGE : Math.min(PAGE, end - Number(cursor));
    const read = await api.json<Page>(`${path}?limit=${limit}${cursor === undefined ? "" : `&after=${encodeURIComponent(cursor)}`}`, undefined, signal);
    const pageSource = read.source ?? "transcript";
    if (source && source !== pageSource) return null;
    source = pageSource;
    messages = merge(messages, read.messages ?? []);
    more = read.more === true && read.cursor !== cursor && (end === undefined || Number(read.cursor) < end);
    cursor = read.cursor ?? cursor;
  }
  return { messages, source, cursor, more };
}

async function extend(api: WorkbenchApi, path: string, chat: ChatData, budget: { pages: number }, signal: AbortSignal): Promise<ChatData | null> {
  const latest = await readPages(api, path, { messages: chat.messages, cursor: chat.cursor, source: chat.messageSource }, budget, signal);
  if (!latest) return null;
  let { messages } = latest, { from, earlier } = chat;
  if (from > chat.floor && (earlier || messages.length < ENOUGH)) {
    const start = Math.max(chat.floor, from - WINDOW_EVENTS);
    const read = await readPages(api, path, earlier ?? { messages: [], cursor: String(start), source: latest.source }, budget, signal, from);
    if (!read) return null;
    earlier = Number(read.cursor) < from ? read : undefined;
    if (!earlier) {
      messages = merge(read.messages, messages);
      from = start;
    }
  }
  const cut = chat.cut || messages.length > KEEP;
  return { messages: messages.slice(-KEEP), messageSource: latest.source, cursor: latest.cursor, newerUnread: latest.more, olderUnread: cut || from > 0, from, floor: chat.floor, cut, earlier };
}

export async function loadChat(api: WorkbenchApi, session: object, path: string, signal: AbortSignal, last: ChatData | undefined): Promise<ChatData> {
  const details = asRecord(session), end = asNumber(details?.seq) ?? 0, from = Math.max(0, end - WINDOW_EVENTS);
  const fresh: ChatData = details?.backend === "cmux"
    ? { messages: [], from: 0, floor: 0, cut: true }
    : { messages: [], cursor: String(from), from, floor: Math.max(0, end - REACH_EVENTS), cut: false };
  const budget = { pages: PAGES_PER_LOAD };
  const followed = last && await extend(api, path, last, budget, signal).catch(error => {
    if ((error as { code?: unknown } | null)?.code === "invalid-cursor") return null;
    throw error;
  });
  const chat = followed ?? await extend(api, path, fresh, budget, signal);
  if (!chat) throw new Error("The host changed the source of this conversation while it was loading.");
  return chat;
}
