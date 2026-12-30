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
type Page = { messages?: SessionChatMessageView[]; cursor?: string; more?: boolean; source?: Source };

export interface ChatData extends Pick<SessionDetailData, "messages" | "messageSource" | "olderUnread" | "newerUnread"> {
  readonly messages: Messages;
  readonly cursor?: string;
  readonly from: number;
  readonly floor: number;
  readonly cut: boolean;
}

const merge = (...parts: Messages[]) => [...new Map(parts.flat().map(message => [message.id, message])).values()];

async function readPages(api: WorkbenchApi, path: string, from: { cursor?: string; source?: Source; end?: number }, signal: AbortSignal) {
  let { cursor, source } = from, messages: Messages = [], more = true;
  for (let page = 0; more && page < PAGES_PER_LOAD; page += 1) {
    const limit = from.end === undefined ? PAGE : Math.min(PAGE, from.end - Number(cursor));
    const read = await api.json<Page>(`${path}?limit=${limit}${cursor === undefined ? "" : `&after=${encodeURIComponent(cursor)}`}`, undefined, signal);
    const pageSource = read.source ?? "transcript";
    if (source && source !== pageSource) return null;
    source = pageSource;
    messages = merge(messages, read.messages ?? []);
    more = read.more === true && read.cursor !== cursor && (from.end === undefined || Number(read.cursor) < from.end);
    cursor = read.cursor ?? cursor;
  }
  return { messages, source, cursor, more };
}

async function extend(api: WorkbenchApi, path: string, chat: ChatData, signal: AbortSignal): Promise<ChatData | null> {
  const latest = await readPages(api, path, { cursor: chat.cursor, source: chat.messageSource }, signal);
  if (!latest) return null;
  let messages = merge(chat.messages, latest.messages), { from, floor } = chat;
  if (from > floor && messages.length < ENOUGH) {
    const start = Math.max(floor, from - WINDOW_EVENTS);
    const earlier = await readPages(api, path, { cursor: String(start), source: latest.source, end: from }, signal);
    if (!earlier) return null;
    if (Number(earlier.cursor) < from) floor = from;
    else {
      messages = merge(earlier.messages, messages);
      from = start;
    }
  }
  const cut = chat.cut || messages.length > KEEP;
  return { messages: messages.slice(-KEEP), messageSource: latest.source, cursor: latest.cursor, newerUnread: latest.more, olderUnread: cut || from > 0, from, floor, cut };
}

export async function loadChat(api: WorkbenchApi, session: object, path: string, signal: AbortSignal, last: ChatData | undefined): Promise<ChatData> {
  const details = asRecord(session), end = asNumber(details?.seq) ?? 0, from = Math.max(0, end - WINDOW_EVENTS);
  const fresh: ChatData = details?.backend === "cmux"
    ? { messages: [], from: 0, floor: 0, cut: true }
    : { messages: [], cursor: String(from), from, floor: Math.max(0, end - REACH_EVENTS), cut: false };
  const followed = last && await extend(api, path, last, signal).catch(error => {
    if ((error as { code?: unknown } | null)?.code === "invalid-cursor") return null;
    throw error;
  });
  const chat = followed ?? await extend(api, path, fresh, signal);
  if (!chat) throw new Error("The host changed the source of this conversation while it was loading.");
  return chat;
}
