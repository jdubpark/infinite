import { useEffect, useState, type ReactNode } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useLocalSearchParams, useRouter } from "expo-router";
import type { Connection } from "../api/client";
import { loadConnection } from "../store/connection";
import { Button } from "./Button";
import { MachineAccess } from "./MachineAccess";
import { theme } from "../theme";

export function ConnectedScreen({ missing, render }: { missing: string; render: (connection: Connection, machine?: string) => ReactNode }) {
  const { machine } = useLocalSearchParams<{ machine?: string }>();
  const router = useRouter();
  const [connection, setConnection] = useState<Connection | null>(null);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    let active = true;
    loadConnection(machine).then(value => { if (active) setConnection(value); })
      .catch(() => {}).finally(() => { if (active) setLoaded(true); });
    return () => { active = false; };
  }, [machine]);
  return <SafeAreaView style={{ flex: 1, backgroundColor: theme.colors.paper }}>
    {connection ? <MachineAccess connection={connection}>{render(connection, machine)}</MachineAccess> : <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 16, padding: 24 }}>
      {!loaded ? <ActivityIndicator color={theme.colors.forest} /> : <>
        <Text accessibilityRole="alert" style={{ textAlign: "center", color: theme.colors.mutedInk, fontSize: 15, lineHeight: 21 }}>{missing}</Text>
        <Button title="Machines" glyph="machine" onPress={() => router.replace("/")} />
      </>}
    </View>}
  </SafeAreaView>;
}
