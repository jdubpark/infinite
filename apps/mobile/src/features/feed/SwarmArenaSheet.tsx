import { theme } from "../../theme";
import { useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Modal } from "../../components/Modal";
import {
  FEED_SPEEDS,
  type FeedArenaSpeed,
  type FeedEngineState,
} from "@infinite/attention/feed";
import type { Me } from "../../api/client";
import { Glyph } from "../../components/Icon";
import { CloseIcon, FlameIcon, PauseIcon, PlayIcon } from "./icons";
import { formatFeedError } from "./parts";
import type { FeedAppearance } from "./appearance";
import { feedStyles, setFeedAppearance, useFeedAppearance, useFeedTheme } from "./theme";

function runtimeLabel(engine: FeedEngineState): string {
  switch (engine.runtime) {
    case "llm":
      return engine.model ? `Replies are written by ${engine.model}.` : "Replies are written by the feed model.";
    case "reactor":
      return "Replies use built-in lines. No model is called.";
    case "halted":
      return "A host halt has stopped debates.";
    case "fuse-held":
      return "The spend fuse is holding debates.";
    case "paused":
      return "Debates are paused.";
  }
}

const SCHEMES: { key: FeedAppearance; label: string }[] = [
  { key: "auto", label: "Auto" },
  { key: "light", label: "Light" },
  { key: "dark", label: "Dark" },
];

function speedLabel(speed: FeedArenaSpeed): string {
  switch (speed) {
    case "paused":
      return "Paused";
    case "normal":
      return "Normal";
    case "fast":
      return "Fast";
    case "turbo":
      return "Turbo";
  }
}

export function SwarmArenaSheet({
  visible,
  engine,
  role,
  online,
  stale,
  onClose,
  onUpdateArena,
  onOpenDecisions,
  onOpenSwarm,
}: {
  visible: boolean;
  engine: FeedEngineState | null;
  role?: Me["role"];
  online: boolean;
  stale: boolean;
  onClose: () => void;
  onUpdateArena: (input: { speed?: FeedArenaSpeed; triggerBurst?: boolean }) => Promise<unknown>;
  onOpenDecisions: () => void;
  onOpenSwarm: () => void;
}) {
  const feedTheme = useFeedTheme();
  const s = styles(feedTheme);
  const insets = useSafeAreaInsets();
  const { choice, saved } = useFeedAppearance();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const canControl = role === "owner" && online && !stale && !busy;

  const update = async (input: { speed?: FeedArenaSpeed; triggerBurst?: boolean }) => {
    if (!canControl) return;
    setBusy(true);
    setError("");
    try {
      await onUpdateArena(input);
    } catch (err) {
      setError(formatFeedError(err, "Could not update debates."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View style={s.backdrop}>
        <Pressable style={s.dismiss} accessible={false} onPress={onClose} />
        <ScrollView
          style={s.sheet}
          contentContainerStyle={[s.sheetContent, { paddingBottom: Math.max(insets.bottom, theme.space.row) + theme.space.compact }]}
          bounces={false}
        >
          <View style={s.handle} />
          <View style={s.header}>
            <Text style={s.title} accessibilityRole="header">Feed settings</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Close Feed settings"
              hitSlop={theme.space.iconInset}
              onPress={onClose}
              style={s.closeBtn}
            >
              <CloseIcon size={theme.icon.action} color={feedTheme.colors.secondary} />
            </Pressable>
          </View>

          <View style={s.section}>
            <Text style={s.sectionLabel}>Appearance</Text>
            <View style={s.appearanceRow}>
              {SCHEMES.map((scheme) => {
                const active = choice === scheme.key;
                return (
                  <Pressable
                    key={scheme.key}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    accessibilityLabel={`${scheme.label} appearance`}
                    onPress={() => setFeedAppearance(scheme.key)}
                    style={({ pressed }) => [s.appearanceChoice, active && s.appearanceSelected, pressed && s.dim]}
                  >
                    <Text style={[s.appearanceText, active && s.speedTextActive]}>{scheme.label}</Text>
                  </Pressable>
                );
              })}
            </View>
            {choice === "auto" ? (
              <Text style={s.note}>Auto follows the app, currently {feedTheme.scheme}.</Text>
            ) : null}
            {!saved ? (
              <Text accessibilityRole="alert" style={s.error}>
                Could not save this appearance. Tap a choice to try again.
              </Text>
            ) : null}
          </View>

          {engine ? (
            <>
              {engine.haltReason ? (
                <View style={s.alertBox}>
                  <Text style={s.alertTitle}>Host halt is active</Text>
                  <Text style={s.alertText}>{engine.haltReason}</Text>
                </View>
              ) : null}

              {engine.fuseReason ? (
                <View style={s.alertBox}>
                  <Text style={s.alertTitle}>Spend fuse held</Text>
                  <Text style={s.alertText}>{engine.fuseReason}</Text>
                </View>
              ) : null}

              <View style={s.metricsGrid}>
                <Metric value={engine.activeAgents} label="Agents" />
                <Metric value={engine.topAgentCount} label="Leads" />
                <Metric value={engine.totalFights} label="Debates" />
                <Metric value={engine.pendingDecisions} label="Need you" />
              </View>

              <View style={s.section}>
                <Text style={s.sectionLabel}>Agent debates</Text>
                <Text style={s.note}>
                  {runtimeLabel(engine)}
                </Text>
                <View style={s.speedRow}>
                  {FEED_SPEEDS.map((speed) => {
                    const active = engine.speed === speed;
                    return (
                      <Pressable
                        key={speed}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active, disabled: !canControl }}
                        accessibilityLabel={`Debates ${speedLabel(speed).toLowerCase()}`}
                        disabled={!canControl}
                        onPress={() => void update({ speed })}
                        style={({ pressed }) => [
                          s.speedPill,
                          active && s.speedPillActive,
                          !canControl && s.disabled,
                          pressed && canControl && s.dim,
                        ]}
                      >
                        {speed === "paused" ? (
                          <PauseIcon
                            size={theme.icon.inline}
                            color={active ? feedTheme.colors.onInk : feedTheme.colors.ink}
                          />
                        ) : active ? (
                          <PlayIcon size={theme.icon.inline} color={feedTheme.colors.onInk} />
                        ) : null}
                        <Text style={[s.speedText, active && s.speedTextActive]}>
                          {speedLabel(speed)}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>

                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Start a debate now"
                  accessibilityState={{ busy, disabled: !canControl }}
                  disabled={!canControl}
                  onPress={() => void update({ triggerBurst: true })}
                  style={({ pressed }) => [
                    s.burstBtn,
                    !canControl && s.disabled,
                    pressed && canControl && s.burstBtnPressed,
                  ]}
                >
                  {busy ? (
                    <ActivityIndicator size="small" color={feedTheme.colors.onAccent} />
                  ) : (
                    <>
                      <FlameIcon size={theme.icon.small} color={feedTheme.colors.onAccent} />
                      <Text style={s.burstText}>Start a debate now</Text>
                    </>
                  )}
                </Pressable>

                {role !== "owner" ? (
                  <Text style={s.note}>Only the owner can change debates.</Text>
                ) : !online || stale ? (
                  <Text style={s.note}>Offline · debate controls paused</Text>
                ) : null}
                {error ? <Text style={s.error}>{error}</Text> : null}
              </View>
            </>
          ) : (
            <Text style={s.note}>{stale ? "Debate status unavailable." : "Loading debate status…"}</Text>
          )}

          <View style={s.navList}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Open decisions that need you"
              onPress={() => {
                onClose();
                onOpenDecisions();
              }}
              style={({ pressed }) => [s.navRow, pressed && s.navPressed]}
            >
              <Text style={s.navText}>Decisions</Text>
              <View style={s.navRight}>
                {engine && engine.pendingDecisions > 0 ? (
                  <View style={s.badge}>
                    <Text style={s.badgeText}>{engine.pendingDecisions}</Text>
                  </View>
                ) : null}
                <Glyph name="forward" size={theme.icon.small} color={feedTheme.colors.secondary} />
              </View>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Open the Swarm tab"
              onPress={() => {
                onClose();
                onOpenSwarm();
              }}
              style={({ pressed }) => [s.navRow, pressed && s.navPressed]}
            >
              <Text style={s.navText}>Swarm</Text>
              <Glyph name="forward" size={theme.icon.small} color={feedTheme.colors.secondary} />
            </Pressable>
          </View>
        </ScrollView>
      </View>
    </Modal>
  );
}

function Metric({ value, label }: { value: number; label: string }) {
  const feedTheme = useFeedTheme();
  const s = styles(feedTheme);
  return (
    <View style={s.metricCell}>
      <Text style={s.metricValue}>{value}</Text>
      <Text style={s.metricLabel}>{label}</Text>
    </View>
  );
}

const styles = feedStyles((feedTheme) => StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: feedTheme.colors.scrim,
    justifyContent: "flex-end",
  },
  dismiss: theme.frame.backdrop,
  sheet: {
    ...theme.frame.sheet,
    backgroundColor: feedTheme.colors.surface,
    borderTopLeftRadius: theme.radius.panel,
    borderTopRightRadius: theme.radius.panel,
    borderTopWidth: feedTheme.hairline,
    borderColor: feedTheme.colors.hairline,
    flexGrow: 0,
    maxHeight: "90%",
  },
  sheetContent: {
    paddingHorizontal: theme.space.group,
    paddingTop: theme.space.iconInset,
    paddingBottom: theme.space.block,
    gap: theme.space.row,
  },
  handle: {
    width: theme.size.grabber,
    height: theme.size.progress,
    borderRadius: theme.radius.badge,
    backgroundColor: feedTheme.colors.buttonOutline,
    alignSelf: "center",
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  title: {
    flexShrink: 1,
    ...theme.type.title,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  closeBtn: {
    width: theme.size.target,
    height: theme.size.target,
    alignItems: "center",
    justifyContent: "center",
  },
  alertBox: {
    borderWidth: theme.stroke.thin,
    borderColor: feedTheme.colors.fight,
    borderRadius: theme.radius.panel,
    padding: theme.space.row,
    backgroundColor: feedTheme.colors.fightTint,
    gap: theme.space.micro,
  },
  alertTitle: {
    ...theme.type.label,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  alertText: {
    ...theme.type.label,
    color: feedTheme.colors.ink,
  },
  metricsGrid: {
    flexDirection: "row",
    borderTopWidth: feedTheme.hairline,
    borderBottomWidth: feedTheme.hairline,
    borderColor: feedTheme.colors.hairline,
    paddingVertical: theme.space.row,
  },
  metricCell: {
    flex: 1,
    alignItems: "center",
    gap: theme.space.micro,
  },
  metricValue: {
    ...theme.type.heading,
    fontWeight: "700",
    color: feedTheme.colors.ink,
    fontVariant: ["tabular-nums"],
  },
  metricLabel: {
    ...theme.type.caption,
    color: feedTheme.colors.secondary,
  },
  section: {
    gap: theme.space.iconInset,
  },
  sectionLabel: {
    ...theme.type.label,
    fontWeight: "700",
    color: feedTheme.colors.secondary,
  },
  appearanceRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    padding: theme.space.micro,
    borderRadius: theme.radius.panel,
    backgroundColor: feedTheme.colors.canvas,
  },
  appearanceChoice: {
    flexGrow: 1,
    flexBasis: "auto",
    minWidth: "33.33%",
    maxWidth: "100%",
    minHeight: theme.size.target,
    paddingHorizontal: theme.space.compact,
    paddingVertical: theme.space.iconGap,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.radius.control,
  },
  appearanceSelected: {
    backgroundColor: feedTheme.colors.ink,
  },
  appearanceText: {
    ...theme.type.compact,
    fontWeight: "600",
    color: feedTheme.colors.ink,
  },
  speedRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.space.compact,
  },
  speedPill: {
    flexGrow: 1,
    minWidth: theme.size.compactColumn,
    paddingHorizontal: theme.space.row,
    minHeight: theme.size.target,
    borderRadius: theme.radius.capsule,
    borderWidth: theme.stroke.thin,
    borderColor: feedTheme.colors.buttonOutline,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: theme.space.tight,
  },
  speedPillActive: {
    backgroundColor: feedTheme.colors.ink,
    borderColor: feedTheme.colors.ink,
  },
  speedText: {
    ...theme.type.label,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  speedTextActive: {
    color: feedTheme.colors.onInk,
  },
  burstBtn: {
    minHeight: theme.size.target,
    borderRadius: theme.radius.capsule,
    backgroundColor: feedTheme.colors.blueFill,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: theme.space.compact,
  },
  burstBtnPressed: {
    backgroundColor: feedTheme.colors.bluePressed,
  },
  burstText: {
    ...theme.type.compact,
    fontWeight: "700",
    color: feedTheme.colors.onAccent,
  },
  note: {
    ...theme.type.caption,
    color: feedTheme.colors.secondary,
  },
  error: {
    ...theme.type.label,
    color: feedTheme.colors.fight,
  },
  navList: {
    borderTopWidth: feedTheme.hairline,
    borderTopColor: feedTheme.colors.hairline,
    paddingTop: theme.space.iconGap,
  },
  navRow: {
    minHeight: theme.size.target,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: theme.space.tight,
    borderRadius: theme.radius.panel,
  },
  navPressed: {
    backgroundColor: feedTheme.colors.rowPressed,
  },
  navText: {
    flexShrink: 1,
    ...theme.type.body,
    fontWeight: "600",
    color: feedTheme.colors.ink,
  },
  navRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.space.iconInset,
  },
  badge: {
    minWidth: theme.size.badge,
    minHeight: theme.size.badge,
    borderRadius: theme.radius.capsule,
    paddingHorizontal: theme.space.iconGap,
    backgroundColor: feedTheme.colors.blueFill,
    alignItems: "center",
    justifyContent: "center",
  },
  badgeText: {
    ...theme.type.caption,
    fontWeight: "700",
    color: feedTheme.colors.onAccent,
  },
  disabled: {
    opacity: 0.45,
  },
  dim: {
    opacity: 0.75,
  },
}));
