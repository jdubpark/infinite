import {
  ActivityIndicator,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useEffect } from "react";
import { useRouter } from "expo-router";
import { PROVIDER_NAMES } from "@infinite/attention";
import {
  api,
  connectionHost,
  connectionKey,
  type Connection,
  type Me,
  type SessionDetail,
} from "../../api/client";
import { usePoll } from "../../api/usePoll";
import { Button } from "../../components/Button";
import { Composer, type ComposerAccess } from "../../components/Composer";
import { LiveStatus, TopBar } from "../../components/Glass";
import { theme } from "../../theme";
import { InputNotices } from "../../dictation/DictationControls";
import { useDictation } from "../../dictation/useDictation";
import { MissionManagedLine } from "../board/MissionManagedLine";
import { useDockLayout } from "../../components/keyboard";
import { SessionDock } from "./SessionDock";
import { useControlSync, useSessionControl } from "./useSessionControl";
import { KEYS, useSteering } from "./useSteering";

export function Terminal({
  connection,
  id,
  backLabel = "Sessions",
}: {
  connection: Connection;
  id: string;
  backLabel?: string;
}) {
  const router = useRouter();
  const layout = useDockLayout();
  const control = useSessionControl(connection, id);
  const { data, online, stale, seen, refresh } = usePoll(
    async () => {
      const revision = control.generation();
      const [session, me] = await Promise.all([
        api<SessionDetail>(connection, `/sessions/${id}`),
        api<Me>(connection, "/me"),
      ]);
      return { session, me, revision };
    },
    1500,
    [connection, id],
  );
  useControlSync(control, data, stale);
  const session = data?.session ?? null;
  const missionId = session?.managedBy?.missionId;
  const needsYou = session?.attention.state === "needs-you";
  const missionLocked = Boolean(missionId) && !needsYou;
  const role = data?.me.role;
  const environment = data?.me.environment ?? "";
  const requiresControl = !missionLocked && session?.capabilities?.inputControl === 1;
  const { forget } = control;
  useEffect(() => {
    if (missionLocked) forget(true);
  }, [forget, missionLocked]);
  const steering = useSteering(connection, id, refresh, control, {
    force: true,
    draftKey: `${connectionKey(connection)}/${id}/terminal`,
    requiresControl,
    managed: missionLocked,
  });
  const running = session?.status === "running";
  const controlled = !requiresControl || control.lease !== null;
  const canSteer =
    online && running && role !== undefined && role !== "viewer" && controlled && !missionLocked;
  const canSend = canSteer && !steering.busy && Boolean(steering.text.trim());
  const composerShown = role !== undefined && role !== "viewer" && !missionLocked && running;
  const fieldShown = composerShown && controlled;
  const dictation = useDictation({
    connection,
    value: steering.text,
    onChange: steering.setText,
    maxLength: 32000,
    disabled: !fieldShown || steering.busy || steering.pending,
  });
  function send() {
    if (!canSend) return;
    void steering.send();
  }
  async function takeControl(takeover: boolean) {
    await control.claim(takeover);
    refresh();
  }
  const access: ComposerAccess | undefined = !requiresControl
    ? undefined
    : control.lease
      ? { kind: "held", onRelease: () => { control.forget(true); refresh(); } }
      : { kind: "take", holder: control.holder?.label, busy: control.busy, disabled: !online, onTake: () => void takeControl(Boolean(control.holder)) };
  function back() {
    if (router.canGoBack()) router.back();
    else router.replace({ pathname: "/", params: { machine: connectionKey(connection) } });
  }
  const status = stale ? session ? "Last received view. Input is paused until the host reconnects." : "Can't reach this machine." : null;
  const notices = status || dictation.notice ? <InputNotices dictation={dictation} message={status}
    embedded={layout.short && !!session} onRefresh={stale && !session ? refresh : undefined} /> : null;
  return (
    <View style={s.fill} onLayout={layout.onLayout}>
      <TopBar onLayout={layout.onHeaderLayout} backLabel={backLabel} onBack={back} title="Terminal" right={<LiveStatus online={online} seen={seen} stale={stale} />} />
      {!layout.short || !session ? notices : null}
      {!session ? (
        <View style={s.empty}>
          <ActivityIndicator />
          <Text style={s.body}>Waiting for this session…</Text>
        </View>
      ) : (
        <>
          <ScrollView style={layout.record} contentContainerStyle={s.scrollBody}>
            <View style={s.titleBlock}>
              <Text style={s.title} accessibilityRole="header" numberOfLines={2}>{session.title}</Text>
              <Text style={s.small}>
                {PROVIDER_NAMES[session.provider]} · {session.status}
              </Text>
              <Text style={s.small}>
                {environment === "local" ? "Local host" : "Cloud host"} ·{" "}
                {session.pid ? `PID ${session.pid}` : "No live process"}
              </Text>
              <Text style={s.small}>
                {connection.label ? `${connection.label} · ` : ""}{connectionHost(connection)} ·{" "}
                {online
                  ? `Updated ${seen}`
                  : seen
                    ? `Cached view from ${seen}`
                    : "Waiting for a fresh response…"}
              </Text>
            </View>
            <Text style={s.label} accessibilityRole="header">Current screen</Text>
            <Text selectable style={s.screen}>
              {session.screen || "This process has no current screen."}
            </Text>
          </ScrollView>
          <SessionDock style={layout.dock} notices={layout.short ? notices : null} control={control} steering={steering} canSend={canSend} send={send}>
            {missionId ? <MissionManagedLine missionId={missionId} machine={connectionKey(connection)} style={s.managedLine} /> : null}
            {composerShown ? (
              <Composer
                compact={layout.compact}
                canSteer={canSteer}
                access={access}
                busy={steering.busy}
                pending={steering.pending}
                text={steering.text}
                onChangeText={steering.setText}
                onSend={send}
                dictation={dictation}
              >
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  keyboardShouldPersistTaps="handled"
                  style={s.fill}
                  contentContainerStyle={s.keysRow}
                >
                  {KEYS.map((key) => (
                    <Button
                      key={key}
                      compact
                      title={key[0].toUpperCase() + key.slice(1)}
                      onPress={() => steering.sendKey(key)}
                      secondary
                      disabled={!canSteer || steering.busy}
                    />
                  ))}
                </ScrollView>
              </Composer>
            ) : null}
          </SessionDock>
        </>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  keysRow: { flexDirection: "row", alignItems: "center", gap: theme.space.iconGap },
  managedLine: { marginHorizontal: theme.space.inset, marginTop: theme.space.iconGap, marginBottom: theme.space.compact },
  small: { ...theme.type.caption, color: theme.colors.mutedInk },
  empty: { padding: theme.space.block, gap: theme.space.inset },
  body: {
    ...theme.type.compact,
    color: theme.colors.mutedInk,
    marginBottom: theme.space.group,
  },
  titleBlock: { paddingBottom: theme.space.row, gap: theme.space.tight },
  title: {
    ...theme.type.title,
    fontWeight: "600",
    color: theme.colors.ink,
    marginBottom: theme.space.tight,
  },
  scrollBody: { paddingHorizontal: theme.space.inset, paddingTop: theme.space.micro, paddingBottom: theme.space.row },
  label: {
    ...theme.type.label,
    fontWeight: "600",
    color: theme.colors.ink,
    marginBottom: theme.space.iconGap,
    marginTop: theme.space.compact,
  },
  screen: {
    fontFamily: theme.mono,
    ...theme.type.caption,
    padding: theme.space.inset,
    borderRadius: theme.radius.panel,
    backgroundColor: theme.colors.screenSurface,
    color: theme.colors.screenInk,
  },
});
