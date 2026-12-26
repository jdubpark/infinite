import { useEffect, useState, type ReactNode } from "react";
import { ActivityIndicator, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useLocalSearchParams, useRouter } from "expo-router";
import type { Connection } from "../../api/client";
import { loadConnection } from "../../store/connection";
import { Button } from "../../components/Button";
import { MachineAccess } from "../../components/MachineAccess";
import { theme } from "../../theme";

export function SessionGate({
  render,
}: {
  render: (connection: Connection, id: string) => ReactNode;
}) {
  const { id, machine } = useLocalSearchParams<{ id: string; machine?: string }>();
  const router = useRouter();
  const [saved, setSaved] = useState<{ connection: Connection; machine?: string } | null>(null);
  const connection = saved?.machine === machine ? saved?.connection : null;
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    loadConnection(machine)
      .then((value) => {
        if (!active) return;
        if (value) setSaved({ connection: value, machine });
        else { setError("Pair this machine to open the session."); }
      })
      .catch(() =>
        setError(
          "Could not open the saved connection. Pair again.",
        ),
      );
    return () => { active = false; };
  }, [machine, router]);
  return (
    <SafeAreaView style={s.safe}>
      {connection && id ? (
        <View key={`${machine}/${id}`} style={s.safe}><MachineAccess connection={connection}>{render(connection, id)}</MachineAccess></View>
      ) : error ? (
        <View style={s.center}>
          <Text accessibilityRole="alert" style={s.error}>{error}</Text>
          <Button glyph="machine" title="Machines" onPress={() => router.replace("/")} />
        </View>
      ) : (
        <ActivityIndicator style={s.center} color={theme.colors.forest} />
      )}
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  safe: { flex: 1, backgroundColor: theme.colors.paper },
  center: { flex: 1, justifyContent: "center", alignItems: "center", gap: theme.space.inset, padding: theme.space.section },
  error: {
    color: theme.colors.error,
    ...theme.type.compact,
    textAlign: "center",
  },
});
