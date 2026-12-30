import { useState, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { Attention, SessionProvider } from "@infinite/attention";
import { providerName, SESSION_KIND } from "../status";
import { theme } from "../theme";
import { Button } from "./Button";
import { StatusIcon } from "./Icon";

const PREVIEW_CHARS = 280;

function elapsed(iso: string): string {
  const minutes = Math.floor(
    Math.max(0, Date.now() - new Date(iso).getTime()) / 60000,
  );
  if (minutes < 1) return "under a minute";
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

export function NowCard({
  attention,
  provider,
  pickedLine,
  exitCode,
  outputTailIncomplete,
  onOpenTerminal,
}: {
  attention: Attention;
  provider: SessionProvider;
  pickedLine?: string;
  exitCode?: number;
  outputTailIncomplete?: boolean;
  onOpenTerminal: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  switch (attention.state) {
    case "needs-you":
      if (attention.prompt) return null;
      return (
        <Card state="needs-you" heading="Needs you">
          <Text style={s.body}>
            {attention.now || `${providerName(provider)} needs you`}
          </Text>
          <Button compact secondary glyph="terminal" title="Open terminal" onPress={onOpenTerminal} />
        </Card>
      );
    case "working":
      return (
        <Card state="working" heading="Working" time={elapsed(attention.since)}>
          {attention.now ? <Text style={s.body}>{attention.now}</Text> : null}
        </Card>
      );
    case "turn-finished": {
      const message = attention.lastMessage?.trim() ?? "";
      const long = message.length > PREVIEW_CHARS;
      return (
        <Card state="turn-finished" heading="Finished a turn" time={`${elapsed(attention.since)} ago`}>
          {pickedLine ? <Text selectable style={s.headline}>{pickedLine}</Text> : null}
          <Text selectable style={s.body}>
            {!message
              ? "No closing message."
              : long && !expanded
                ? `${message.slice(0, PREVIEW_CHARS).trimEnd()}…`
                : message}
          </Text>
          {long ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded }}
              onPress={() => setExpanded((value) => !value)}
              style={({ pressed }) => [s.toggle, pressed && s.pressed]}
            >
              <Text style={s.toggleText}>
                {expanded ? "Show less" : "Read more"}
              </Text>
            </Pressable>
          ) : null}
        </Card>
      );
    }
    case "idle":
      return (
        <Card state="idle" heading="Idle" time={elapsed(attention.since)} />
      );
    case "exited":
      return (
        <Card state="exited" heading="Process exited">
          {exitCode !== undefined ? (
            <Text style={s.body}>Exit code {exitCode}.</Text>
          ) : null}
          {outputTailIncomplete ? (
            <Text style={s.meta}>The recording may be missing the session’s last output.</Text>
          ) : null}
        </Card>
      );
    case "unavailable":
      return (
        <Card state="unavailable" heading="Unreachable">
          <Text style={s.body}>
            Host can’t reach it. It may still be running.
          </Text>
        </Card>
      );
    case "recording-error":
      return (
        <Card state="recording-error" heading="Recording error">
          <Text style={s.body}>
            Recording failed; process suspended.
          </Text>
        </Card>
      );
  }
}

function Card({
  state,
  heading,
  time,
  children,
}: {
  state: Attention["state"];
  heading: string;
  time?: string;
  children?: ReactNode;
}) {
  return (
    <View style={s.card} accessibilityRole="summary">
      <View style={s.head}>
        <StatusIcon kind={SESSION_KIND[state]} size={theme.icon.small} />
        <Text style={s.heading}>{heading}</Text>
        {time ? <Text style={s.meta}>{time}</Text> : null}
      </View>
      {children}
    </View>
  );
}

const s = StyleSheet.create({
  card: {
    paddingBottom: theme.space.row,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.rule,
    gap: theme.space.tight,
  },
  head: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: theme.space.compact },
  heading: { ...theme.type.compact, fontWeight: "600", color: theme.colors.ink },
  body: { ...theme.type.compact, color: theme.colors.ink },
  headline: { ...theme.type.compact, fontWeight: "600", color: theme.colors.ink },
  meta: { ...theme.type.label, color: theme.colors.mutedInk },
  toggle: { minHeight: theme.size.target, justifyContent: "center", alignSelf: "flex-start" },
  pressed: { opacity: 0.6 },
  toggleText: { ...theme.type.compact, fontWeight: "600", color: theme.colors.forest },
});
