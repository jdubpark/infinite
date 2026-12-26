import { useEffect, useRef } from "react";
import { StyleSheet, Text, View } from "react-native";
import { api, type ChatMessage, type Connection, type MessagesPage } from "../../api/client";
import { useLive } from "../../api/useLive";
import { conversationActivity, shouldRefreshConversation, type ConversationActivity } from "./liveState";
import { theme } from "../../theme";

const time = (ts: string) => new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

export function Conversation({ connection, id, onStaleChange }: { connection: Connection; id: string; onStaleChange?: (stale: boolean) => void }) {
  const cursor = useRef<string | number>("");
  const eventCursor = useRef(0);
  const messages = useRef<ChatMessage[]>([]);
  const activity = useRef<{ id: string; value: ConversationActivity | null }>({ id, value: null });
  const { data, loading, stale } = useLive<MessagesPage>(connection, {
    topics: [`session/${id}`], intervalMs: 15000, deps: [id], after: () => eventCursor.current,
    refreshOnEvent(topic, payload) {
      if (topic !== `session/${id}`) return false;
      const previous = activity.current.id === id ? activity.current.value : null;
      const refresh = shouldRefreshConversation(previous, payload);
      activity.current = { id, value: conversationActivity(payload) };
      return refresh;
    },
    async load() {
      const page = await api<MessagesPage>(connection, `/sessions/${id}/messages?limit=100${cursor.current === "" ? "" : `&after=${encodeURIComponent(cursor.current)}`}`);
      cursor.current = page.cursor;
      const merged = new Map(messages.current.map(message => [message.id, message]));
      for (const message of page.messages) merged.set(message.id, message);
      messages.current = [...merged.values()].slice(-500);
      return { ...page, messages: messages.current };
    },
    select(topic, payload, previous) {
      if (topic !== `session/${id}`) return;
      eventCursor.current = Math.max(eventCursor.current, (payload as { events: { cursor: number } }).events.cursor);
      return previous ?? undefined;
    },
  });
  useEffect(() => { onStaleChange?.(stale); }, [onStaleChange, stale]);
  return <View style={s.list}>
    {data ? <Text style={s.note}>{data.source === "recording" ? "From the recording · full output in Terminal" : "Provider conversation"}</Text> : null}
    {data?.messages.map(message => {
      const mine = message.role === "user";
      const who = message.toolName || (message.role === "assistant" ? "Agent" : mine ? "You" : message.role);
      return <View key={message.id} style={[s.message, mine ? s.mine : s.theirs]}>
        <Text style={s.role}>{who}{message.ts ? ` · ${time(message.ts)}` : ""}</Text>
        <Text selectable style={s.text}>{message.text}</Text>
      </View>;
    })}
    {!data?.messages.length ? <Text style={s.note}>{loading ? "Loading conversation…" : "No structured messages are available yet. Open Terminal to see the session output."}</Text> : null}
  </View>;
}
const s = StyleSheet.create({
  list: { gap: theme.space.compact, paddingVertical: theme.space.iconGap }, note: { ...theme.type.label, color: theme.colors.mutedInk, marginBottom: theme.space.micro },
  message: { paddingVertical: theme.space.row, gap: theme.space.tight },
  theirs: { alignSelf: "stretch", borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.rule },
  mine: { alignSelf: "flex-end", paddingHorizontal: theme.space.row, maxWidth: "92%", backgroundColor: theme.colors.selectedRow, borderRadius: theme.radius.control },
  role: { ...theme.type.label, color: theme.colors.mutedInk, fontWeight: "600" },
  text: { ...theme.type.compact, color: theme.colors.ink },
});
