import { useEffect, useState, type ReactNode } from "react";
import { StyleSheet, Text, View } from "react-native";
import { useRouter } from "expo-router";
import { api, ApiError, connectionKey, type Connection } from "../../api/client";
import { Button } from "../../components/Button";
import { TopBar } from "../../components/Glass";
import { theme } from "../../theme";
import { clearUnderstandingSummary } from "./offline-cache";

type Closed = "denied" | "missing";
/** Without a workspace ID, the closure covers every workspace of the machine. */
type Closure = { machine: string; workspaceId?: string; reason: Closed };
const listeners = new Set<(closure: Closure) => void>();

export function machineScope(connection: Connection) {
  return JSON.stringify([connectionKey(connection), connection.url, connection.machineId, connection.relay?.machineId,
    connection.token, connection.access?.clientId, connection.access?.clientSecret]);
}

export function workspaceScope(connection: Connection, workspaceId: string) {
  return JSON.stringify([machineScope(connection), workspaceId]);
}

export function watchClosures(listener: (closure: Closure) => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export async function workspaceApi<T>(connection: Connection, workspaceId: string, path: string, options?: Parameters<typeof api>[2]) {
  try {
    return await api<T>(connection, path, options);
  } catch (error) {
    const read = (options?.method ?? "GET") === "GET" && options?.body === undefined;
    if (error instanceof ApiError && error.status === 401) closeMachine(connection);
    else if (error instanceof ApiError && read && error.status === 403) closeWorkspace(connection, workspaceId, "denied");
    throw error;
  }
}

export function closeWorkspace(connection: Connection, workspaceId: string, reason: Closed) {
  close(connection, reason, workspaceId);
}

/** A rejected device key ends access to every workspace of the machine. */
export function closeMachine(connection: Connection) {
  close(connection, "denied");
}

function close(connection: Connection, reason: Closed, workspaceId?: string) {
  const closure = { machine: machineScope(connection), workspaceId, reason };
  for (const notify of listeners) notify(closure);
  void clearUnderstandingSummary(connection, workspaceId).catch(() => {});
}

export function WorkspaceAccess({ connection, workspaceId, children }: {
  connection: Connection; workspaceId: string; children: ReactNode;
}) {
  const router = useRouter();
  const machine = machineScope(connection);
  const scope = workspaceScope(connection, workspaceId);
  const [blocked, setBlocked] = useState<{ scope: string; reason: Closed }>();
  useEffect(() => watchClosures(closure => {
    if (closure.machine === machine && (closure.workspaceId === undefined || closure.workspaceId === workspaceId))
      setBlocked({ scope, reason: closure.reason });
  }), [machine, scope, workspaceId]);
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
