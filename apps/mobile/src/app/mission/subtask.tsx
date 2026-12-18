import { useEffect, useState } from "react";
import { ActivityIndicator, StyleSheet } from "react-native";
import { useLocalSearchParams } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import type { Connection } from "../../api/client";
import { loadConnection } from "../../store/connection";
import { MissionSubtaskInspector } from "../../features/board/MissionSubtaskInspector";
import { theme } from "../../theme";

export default function MissionSubtaskRoute() {
  const { id, subtask, machine } = useLocalSearchParams<{ id: string; subtask: string; machine?: string }>();
  const [connection, setConnection] = useState<Connection | null>(null);
  useEffect(() => { let live = true; loadConnection(machine).then(value => { if (live) setConnection(value); }); return () => { live = false; }; }, [machine]);
  if (!connection || !id || !subtask) return <SafeAreaView style={s.safe}><ActivityIndicator style={s.loading} color={theme.colors.forest} /></SafeAreaView>;
  return <SafeAreaView style={s.safe}><MissionSubtaskInspector key={`${machine ?? ""}/${id}/${subtask}`} connection={connection} missionId={id} subtaskId={subtask} /></SafeAreaView>;
}

const s = StyleSheet.create({ safe: { flex: 1, backgroundColor: theme.colors.paper }, loading: { marginTop: 100 } });
