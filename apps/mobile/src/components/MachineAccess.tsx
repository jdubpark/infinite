import { useState, useSyncExternalStore, type ReactNode } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useRouter } from "expo-router";
import { accessRefused, api, connectionKey, watchAccess, type Connection } from "../api/client";
import { selectConnection, useConnections } from "../store/connection";
import { theme } from "../theme";
import { Button } from "./Button";
import { TopBar } from "./Glass";
import { Withheld } from "./Modal";

export function MachineAccess({ connection, tab = false, onRemove, children }: {
  connection: Connection; tab?: boolean; onRemove?: () => void; children: ReactNode;
}) {
  const refused = useSyncExternalStore(watchAccess, () => accessRefused(connection));
  return <View style={s.fill}>
    <Withheld.Provider value={refused}>
      <View style={refused ? s.withheld : s.fill}>{children}</View>
    </Withheld.Provider>
    {refused ? <Refused connection={connection} tab={tab} onRemove={onRemove} /> : null}
  </View>;
}

function Refused({ connection, tab, onRemove }: { connection: Connection; tab: boolean; onRemove?: () => void }) {
  const router = useRouter();
  const { profiles } = useConnections();
  const [checking, setChecking] = useState(false);
  const name = machineName(connection);
  async function retry() {
    setChecking(true);
    await api(connection, "/me").catch(() => {});
    setChecking(false);
  }
  return <SafeAreaView edges={["top", "left", "right"]} style={s.page}>
    {tab ? null : <TopBar onBack={() => router.canGoBack() ? router.back() : router.replace("/")} />}
    <ScrollView contentContainerStyle={s.notice}>
      <Text accessibilityRole="header" style={s.title}>Access unavailable</Text>
      <Text accessibilityRole="alert" style={s.body}>This device no longer has access to {name}. Pair it again, or ask the owner of the machine.</Text>
      <Button title="Try again" busy={checking} onPress={() => void retry()} />
      {tab ? <>
        <Button secondary title="Pair again" onPress={() => router.push({ pathname: "/pair", params: { pair: "true" } })} />
        {profiles.filter(profile => connectionKey(profile) !== connectionKey(connection)).map(profile =>
          <Button key={connectionKey(profile)} secondary title={`Switch to ${machineName(profile)}`} onPress={() => void selectConnection(connectionKey(profile))} />)}
        {onRemove ? <Button secondary destructive title={`Remove ${name}`} onPress={onRemove} /> : null}
      </> : <Button secondary glyph="machine" title="Machines" onPress={() => router.replace("/")} />}
    </ScrollView>
  </SafeAreaView>;
}

function machineName(connection: Connection) {
  if (connection.label) return connection.label;
  try { return new URL(connection.url).host; } catch { return "this machine"; }
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  withheld: { display: "none" },
  page: { flex: 1, backgroundColor: theme.colors.paper },
  notice: { padding: theme.space.group, gap: theme.space.inset },
  title: { ...theme.type.title, fontWeight: "600", color: theme.colors.ink },
  body: { ...theme.type.compact, color: theme.colors.secondaryInk },
});
