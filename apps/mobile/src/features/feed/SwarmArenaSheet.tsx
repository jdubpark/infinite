import { useState } from "react";
import { ActivityIndicator, Modal, Pressable, StyleSheet, Text, View } from "react-native";
import {
  FEED_SPEEDS,
  type FeedArenaSpeed,
  type FeedEngineState,
} from "@infinite/attention/feed";
import type { Me } from "../../api/client";
import { CloseIcon, FlameIcon, PauseIcon, PlayIcon, ShareLinkIcon } from "./icons";
import { formatFeedError } from "./parts";
import { feedTheme } from "./theme";

function runtimeLabel(engine: FeedEngineState): string {
  switch (engine.runtime) {
    case "llm":
      return engine.model ? `LLM · ${engine.model}` : "LLM runtime";
    case "reactor":
      return "Reactor runtime";
    case "halted":
      return "Halted";
    case "fuse-held":
      return "Fuse held";
    case "paused":
      return "Paused";
  }
}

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
      setError(formatFeedError(err, "Could not update arena."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View style={s.backdrop}>
        <Pressable style={s.dismiss} accessibilityLabel="Close arena sheet" onPress={onClose} />
        <View style={s.sheet}>
          <View style={s.handle} />
          <View style={s.header}>
            <Text style={s.title}>Swarm arena</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Close arena sheet"
              hitSlop={10}
              onPress={onClose}
              style={s.closeBtn}
            >
              <CloseIcon size={18} color={feedTheme.colors.secondary} />
            </Pressable>
          </View>

          {engine ? (
            <>
              <Text style={s.runtime}>{runtimeLabel(engine)}</Text>

              {engine.haltReason ? (
                <View style={s.alertBox}>
                  <Text style={s.alertTitle}>Host halt active</Text>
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
                <Metric value={engine.activeAgents} label="Active" />
                <Metric value={engine.topAgentCount} label="Top" />
                <Metric value={engine.totalFights} label="Fights" />
                <Metric value={engine.pendingDecisions} label="Decisions" />
              </View>

              <View style={s.section}>
                <Text style={s.sectionLabel}>Arena speed</Text>
                <View style={s.speedRow}>
                  {FEED_SPEEDS.map((speed) => {
                    const active = engine.speed === speed;
                    return (
                      <Pressable
                        key={speed}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        accessibilityLabel={`Speed ${speedLabel(speed)}`}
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
                            size={12}
                            color={active ? feedTheme.colors.black : feedTheme.colors.ink}
                          />
                        ) : active ? (
                          <PlayIcon size={12} color={feedTheme.colors.black} />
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
                  accessibilityLabel="Trigger debate burst"
                  disabled={!canControl}
                  onPress={() => void update({ triggerBurst: true })}
                  style={({ pressed }) => [
                    s.burstBtn,
                    !canControl && s.disabled,
                    pressed && canControl && s.burstBtnPressed,
                  ]}
                >
                  {busy ? (
                    <ActivityIndicator size="small" color={feedTheme.colors.white} />
                  ) : (
                    <>
                      <FlameIcon size={16} color={feedTheme.colors.white} />
                      <Text style={s.burstText}>Trigger debate burst</Text>
                    </>
                  )}
                </Pressable>

                {role !== "owner" ? (
                  <Text style={s.note}>Only the owner can change arena speed or trigger bursts.</Text>
                ) : !online || stale ? (
                  <Text style={s.note}>Offline. Controls re-enable when Feed reconnects.</Text>
                ) : null}
                {error ? <Text style={s.error}>{error}</Text> : null}
              </View>
            </>
          ) : (
            <Text style={s.note}>Arena status is still loading.</Text>
          )}

          <View style={s.navList}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Open decisions queue"
              onPress={() => {
                onClose();
                onOpenDecisions();
              }}
              style={({ pressed }) => [s.navRow, pressed && s.navPressed]}
            >
              <Text style={s.navText}>Decisions queue</Text>
              <View style={s.navRight}>
                {engine && engine.pendingDecisions > 0 ? (
                  <View style={s.badge}>
                    <Text style={s.badgeText}>{engine.pendingDecisions}</Text>
                  </View>
                ) : null}
                <ShareLinkIcon size={16} color={feedTheme.colors.secondary} />
              </View>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Open swarm board"
              onPress={() => {
                onClose();
                onOpenSwarm();
              }}
              style={({ pressed }) => [s.navRow, pressed && s.navPressed]}
            >
              <Text style={s.navText}>Swarm view</Text>
              <ShareLinkIcon size={16} color={feedTheme.colors.secondary} />
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

function Metric({ value, label }: { value: number; label: string }) {
  return (
    <View style={s.metricCell}>
      <Text style={s.metricValue}>{value}</Text>
      <Text style={s.metricLabel}>{label}</Text>
    </View>
  );
}

const s = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: feedTheme.colors.scrim,
    justifyContent: "flex-end",
  },
  dismiss: {
    flex: 1,
  },
  sheet: {
    backgroundColor: feedTheme.colors.surface,
    borderTopLeftRadius: feedTheme.radius.sheet,
    borderTopRightRadius: feedTheme.radius.sheet,
    borderTopWidth: feedTheme.hairline,
    borderColor: feedTheme.colors.hairline,
    paddingHorizontal: 20,
    paddingTop: 10,
    paddingBottom: 32,
    gap: 14,
  },
  handle: {
    width: 36,
    height: 4,
    borderRadius: 2,
    backgroundColor: feedTheme.colors.buttonOutline,
    alignSelf: "center",
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  title: {
    fontSize: 20,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  closeBtn: {
    width: 36,
    height: 36,
    alignItems: "center",
    justifyContent: "center",
  },
  runtime: {
    fontSize: 13,
    color: feedTheme.colors.secondary,
    marginTop: -6,
  },
  alertBox: {
    borderWidth: 1,
    borderColor: feedTheme.colors.fight,
    borderRadius: feedTheme.radius.card,
    padding: 12,
    backgroundColor: feedTheme.colors.fightTint,
    gap: 2,
  },
  alertTitle: {
    fontSize: 13,
    fontWeight: "700",
    color: feedTheme.colors.fight,
  },
  alertText: {
    fontSize: 13,
    lineHeight: 18,
    color: feedTheme.colors.ink,
  },
  metricsGrid: {
    flexDirection: "row",
    borderTopWidth: feedTheme.hairline,
    borderBottomWidth: feedTheme.hairline,
    borderColor: feedTheme.colors.hairline,
    paddingVertical: 12,
  },
  metricCell: {
    flex: 1,
    alignItems: "center",
    gap: 2,
  },
  metricValue: {
    fontSize: 18,
    fontWeight: "700",
    color: feedTheme.colors.ink,
    fontVariant: ["tabular-nums"],
  },
  metricLabel: {
    fontSize: 12,
    color: feedTheme.colors.secondary,
  },
  section: {
    gap: 10,
  },
  sectionLabel: {
    fontSize: 13,
    fontWeight: "700",
    color: feedTheme.colors.secondary,
  },
  speedRow: {
    flexDirection: "row",
    gap: 8,
  },
  speedPill: {
    flex: 1,
    minHeight: 38,
    borderRadius: feedTheme.radius.pill,
    borderWidth: 1,
    borderColor: feedTheme.colors.buttonOutline,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
  },
  speedPillActive: {
    backgroundColor: feedTheme.colors.ink,
    borderColor: feedTheme.colors.ink,
  },
  speedText: {
    fontSize: 13,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  speedTextActive: {
    color: feedTheme.colors.black,
  },
  burstBtn: {
    minHeight: 44,
    borderRadius: feedTheme.radius.pill,
    backgroundColor: feedTheme.colors.blue,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  burstBtnPressed: {
    backgroundColor: feedTheme.colors.bluePressed,
  },
  burstText: {
    fontSize: 15,
    fontWeight: "700",
    color: feedTheme.colors.white,
  },
  note: {
    fontSize: 12,
    lineHeight: 17,
    color: feedTheme.colors.secondary,
  },
  error: {
    fontSize: 13,
    color: feedTheme.colors.fight,
  },
  navList: {
    borderTopWidth: feedTheme.hairline,
    borderTopColor: feedTheme.colors.hairline,
    paddingTop: 6,
  },
  navRow: {
    minHeight: 48,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 4,
    borderRadius: feedTheme.radius.card,
  },
  navPressed: {
    backgroundColor: feedTheme.colors.rowPressed,
  },
  navText: {
    fontSize: 16,
    fontWeight: "600",
    color: feedTheme.colors.ink,
  },
  navRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  badge: {
    minWidth: 22,
    height: 22,
    borderRadius: 11,
    paddingHorizontal: 6,
    backgroundColor: feedTheme.colors.blue,
    alignItems: "center",
    justifyContent: "center",
  },
  badgeText: {
    fontSize: 12,
    fontWeight: "700",
    color: feedTheme.colors.white,
  },
  disabled: {
    opacity: 0.45,
  },
  dim: {
    opacity: 0.75,
  },
});
