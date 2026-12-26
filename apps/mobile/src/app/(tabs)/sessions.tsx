import { ActivityIndicator, StyleSheet, View } from "react-native";
import { useLocalSearchParams, useRouter } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import { closeConnection } from "../../api/client";
import { MachineAccess } from "../../components/MachineAccess";
import { Inbox } from "../../features/inbox/Inbox";
import { forgetMachine, useSharedMachine } from "../../store/machines";
import { unregisterPush } from "../../push/register";
import { theme } from "../../theme";

export default function Sessions() {
  const router = useRouter();
  const { view } = useLocalSearchParams<{ view?: string }>();
  const initialView = view === "teams" || view === "goals" ? view : "sessions";
  const { loaded, active, connection, profiles, select } = useSharedMachine();
  async function disconnect() {
    if (!connection) return;
    const removal = forgetMachine(connection);
    await unregisterPush(connection);
    closeConnection(connection);
    await removal;
    if (profiles.length === 1) router.replace("/pair");
  }
  if (!loaded || !connection) return <SafeAreaView style={s.safe} edges={["top", "left", "right"]}><ActivityIndicator style={s.loading} color={theme.colors.forest} /></SafeAreaView>;
  return <SafeAreaView style={s.safe} edges={["top", "left", "right"]}>
    <View style={s.fill}>
      <MachineAccess key={`${active}/${initialView}`} tab connection={connection} onRemove={() => void disconnect()}><Inbox initialView={initialView} connection={connection} machines={profiles} onSelectMachine={key => void select(key)}
        onAddMachine={() => router.push({ pathname: "/pair", params: { pair: "true" } })} onDisconnect={() => void disconnect()} /></MachineAccess>
    </View>
  </SafeAreaView>;
}

const s = StyleSheet.create({ safe: { flex: 1, backgroundColor: theme.colors.paper }, fill: { flex: 1 }, loading: { marginTop: theme.space.open } });
