import { useEffect, useState, type ReactNode } from "react";
import { StyleSheet, Text, View } from "react-native";
import { useRouter } from "expo-router";
import { api, ApiError, connectionKey, type Connection } from "../../api/client";
import { Button } from "../../components/Button";
import { TopBar } from "../../components/Glass";
import { theme } from "../../theme";
import { clearUnderstandingSummary } from "./offline-cache";

type Closed = "denied" | "missing";
const listeners = new Set<(scope: string, reason: Closed) => void>();

export function workspaceScope(connection: Connection, workspaceId: string) {
  return JSON.stringify([connectionKey(connection), connection.url, connection.machineId, connection.relay?.machineId,
    connection.token, connection.access?.clientId, connection.access?.clientSecret, workspaceId]);
}

export async function workspaceApi<T>(connection: Connection, workspaceId: string, path: string, options?: Parameters<typeof api>[2]) {
  try {
    return await api<T>(connection, path, options);
  } catch (error) {
    const read = (options?.method ?? "GET") === "GET" && options?.body === undefined;
    if (error instanceof ApiError && (error.status === 401 || (read && error.status === 403))) closeWorkspace(connection, workspaceId, "denied");
    throw error;
  }
}

export function closeWorkspace(connection: Connection, workspaceId: string, reason: Closed) {
  const scope = workspaceScope(connection, workspaceId);
  for (const notify of listeners) notify(scope, reason);
  void clearUnderstandingSummary(connection, workspaceId).catch(() => {});
}

export function WorkspaceAccess({ connection, workspaceId, children }: {
  connection: Connection; workspaceId: string; children: ReactNode;
}) {
  const router = useRouter();
  const scope = workspaceScope(connection, workspaceId);
  const [blocked, setBlocked] = useState<{ scope: string; reason: Closed }>();
  useEffect(() => {
    const notify = (closed: string, reason: Closed) => { if (closed === scope) setBlocked({ scope, reason }); };
    listeners.add(notify);
    return () => { listeners.delete(notify); };
  }, [scope]);
  if (blocked?.scope !== scope) return children;
  return <View style={s.fill}>
    <TopBar title="Understand" onBack={() => router.canGoBack() ? router.back()
      : router.replace({ pathname: "/(tabs)/understanding", params: { machine: connectionKey(connection) } })} />
    <View style={s.notice}>
      <Text accessibilityRole="header" style={s.title}>{blocked.reason === "missing" ? "Workspace unavailable" : "Access unavailable"}</Text>
      <Text style={s.body}>{blocked.reason === "missing" ? "This workspace is no longer available on this machine." : "This device no longer has access to this workspace."}</Text>
      <Button title="Try again" secondary onPress={() => setBlocked(undefined)} />
    </View>
  </View>;
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  notice: { padding: 20, gap: 16 },
  title: { fontSize: 20, fontWeight: "600", color: theme.colors.ink },
  body: { fontSize: 15, lineHeight: 22, color: theme.colors.secondaryInk },
});
