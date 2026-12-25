import { useEffect, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useIsFocused, useLocalSearchParams, useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { connectionKey, type Connection } from "../../api/client";
import { MachineAccess } from "../../components/MachineAccess";
import { loadConnection, useConnections } from "../../store/connection";
import { feedStyles, useFeedTheme } from "./theme";

type LoadedState = {
  machine?: string;
  key: string | null;
  error: string;
};

export function FeedGate({
  render,
}: {
  render: (params: { connection: Connection; id?: string; machine?: string; query?: string }) => ReactNode;
}) {
  const feedTheme = useFeedTheme();
  const s = styles(feedTheme);
  const { id, machine, q } = useLocalSearchParams<{ id?: string; machine?: string; q?: string }>();
  const router = useRouter();
  const focused = useIsFocused();
  const { profiles } = useConnections();
  const [saved, setSaved] = useState<LoadedState | null>(null);

  useEffect(() => {
    let active = true;
    loadConnection(machine)
      .then((value) => {
        if (!active) return;
        setSaved(
          value
            ? { machine, key: connectionKey(value), error: "" }
            : { machine, key: null, error: "Pair a machine to open Feed." },
        );
      })
      .catch(() => {
        if (!active) return;
        setSaved({
          machine,
          key: null,
          error: "Could not open the saved connection. Pair again.",
        });
      });
    return () => {
      active = false;
    };
  }, [machine]);

  const current = saved?.machine === machine ? saved : null;
  const connection = profiles.find((profile) => connectionKey(profile) === current?.key);

  return (
    <SafeAreaView edges={["top", "left", "right", "bottom"]} style={s.safe}>
      {focused ? <StatusBar style={feedTheme.scheme === "dark" ? "light" : "dark"} /> : null}
      {connection ? (
        <View key={`${machine ?? "default"}:${id ?? ""}:${q ?? ""}`} style={s.fill}>
          <MachineAccess connection={connection}>{render({ connection, id, machine, query: q })}</MachineAccess>
        </View>
      ) : !current ? (
        <View style={s.center}>
          <ActivityIndicator color={feedTheme.colors.blue} />
        </View>
      ) : (
        <View style={s.center}>
          <Text style={s.missing} accessibilityRole="alert">
            {current.error || "This machine is no longer paired."}
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => router.replace("/")}
            style={({ pressed }) => [s.button, pressed && s.buttonPressed]}
          >
            <Text style={s.buttonText}>Machines</Text>
          </Pressable>
        </View>
      )}
    </SafeAreaView>
  );
}

const styles = feedStyles((feedTheme) => StyleSheet.create({
  safe: { flex: 1, backgroundColor: feedTheme.colors.canvas },
  fill: { flex: 1 },
  center: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24, gap: 16 },
  missing: { fontSize: 15, lineHeight: 21, color: feedTheme.colors.secondary, textAlign: "center" },
  button: {
    minHeight: 48,
    justifyContent: "center",
    paddingHorizontal: 20,
    paddingVertical: 10,
    borderRadius: feedTheme.radius.pill,
    backgroundColor: feedTheme.colors.ink,
  },
  buttonPressed: { opacity: 0.85 },
  buttonText: { fontSize: 15, fontWeight: "700", color: feedTheme.colors.onInk },
}));
