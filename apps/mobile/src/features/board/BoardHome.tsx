import { useEffect, useSyncExternalStore } from "react";
import { ActivityIndicator, StyleSheet } from "react-native";
import { useRouter } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import { api, closeConnection, type Me } from "../../api/client";
import { identifyConnection } from "../../store/connection";
import { forgetMachine, useSharedMachine } from "../../store/machines";
import { clearPushState, getPushStates, registerForPush, subscribePushStates, unregisterPush, type PushState } from "../../push/register";
import { MachineAccess } from "../../components/MachineAccess";
import { Board } from "./Board";
import { theme } from "../../theme";

const PUSH_NOTES: Record<PushState, string> = {
  registered: "Notifications on for this machine",
  degraded: "Notifications degraded: failed to refresh push token",
  denied: "Notifications off: permission denied",
  unavailable: "Notifications unavailable until this build has an EAS project id",
};

export function BoardHome() {
  const router = useRouter();
  const { loaded, active, connection, profiles, select } = useSharedMachine();
  const push = useSyncExternalStore(subscribePushStates, getPushStates);
  useEffect(() => {
    let live = true;
    for (const profile of profiles) void (async () => {
      const me = await api<Me>(profile, "/me");
      if (!live) return;
      if (me.machine?.id) await identifyConnection(profile, me.machine.id);
      if (!live) return;
      if (!me.capabilities?.push) {
        clearPushState(profile);
        return;
      }
      await registerForPush(profile);
    })().catch(() => {});
    return () => { live = false; };
  }, [profiles]);
  async function disconnect() {
    if (!connection) return;
    const removal = forgetMachine(connection);
    await unregisterPush(connection);
    closeConnection(connection);
    await removal;
    if (profiles.length === 1) router.replace("/pair");
  }
  if (!loaded || !connection) return <SafeAreaView edges={["top", "left", "right"]} style={s.safe}><ActivityIndicator style={s.loading} color={theme.colors.forest} /></SafeAreaView>;
  return <SafeAreaView edges={["top", "left", "right"]} style={s.safe}>
    <MachineAccess key={active} tab connection={connection} onRemove={() => void disconnect()}><Board connection={connection} machines={profiles} onSelectMachine={id => void select(id)}
      onAddMachine={() => router.push({ pathname: "/pair", params: { pair: "true" } })} onDisconnect={() => void disconnect()}
      pushNote={push[active] ? PUSH_NOTES[push[active]] : undefined} /></MachineAccess>
  </SafeAreaView>;
}

const s = StyleSheet.create({ safe: { flex: 1, backgroundColor: theme.colors.paper }, loading: { marginTop: theme.space.open } });
