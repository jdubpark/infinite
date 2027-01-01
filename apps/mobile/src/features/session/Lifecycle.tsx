import { useEffect, useRef, useState } from "react";
import { Alert, StyleSheet, Text, View } from "react-native";
import * as Crypto from "expo-crypto";
import { useRouter } from "expo-router";
import { api, ApiError, connectionKey, type Connection, type Me, type SessionDetail } from "../../api/client";
import { Button } from "../../components/Button";
import { theme } from "../../theme";
import { lifecycles } from "../../store/requests";
import { ClearRequest } from "../teams/parts";

export function Lifecycle({ connection, session, role, online, control, refresh, actionsShown }: {
  connection: Connection; session: SessionDetail; role?: Me["role"]; online: boolean; control?: string; refresh: () => void; actionsShown: boolean;
}) {
  const router = useRouter();
  const key = `${connectionKey(connection)}/${session.id}`;
  const lifecycle = lifecycles.use(key);
  const pending = lifecycle.pending;
  const inFlight = useRef(new Set<string>());
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [sendingId, setSendingId] = useState<string>();
  const [record, setRecord] = useState<{ busy: "archive" | "delete" | null; error: string }>({ busy: null, error: "" });
  const busy = Boolean(pending && sendingId === pending.requestId);
  const running = session.status === "running" || session.status === "starting";
  const exited = session.status === "exited";
  const canStop = online && (!session.capabilities?.inputControl || Boolean(control));
  useEffect(() => {
    if (!online) return;
    if (session.status === "exited" && pending?.action === "stop")
      lifecycles.complete(key, pending.requestId, undefined, "Session has exited. The end request was not confirmed; you can resume explicitly.");
    else if (running && lifecycle.result?.id === session.id) lifecycles.clear(key);
  }, [key, online, session.status, session.id, running, pending, lifecycle.result]);
  async function act(action: "stop" | "resume") {
    if (!online || role !== "owner") return;
    const fresh = { action, requestId: Crypto.randomUUID() };
    const request = lifecycles.begin(key, fresh);
    if (inFlight.current.has(request.requestId)) return;
    inFlight.current.add(request.requestId);
    lifecycles.clearMessage(key);
    setSendingId(request.requestId);
    try {
      const result = await api<SessionDetail & { state?: string }>(connection, `/sessions/${session.id}/${request.action}`, { body: { requestId: request.requestId }, control });
      if (result.state === "uncertain") throw new Error("The machine could not confirm the result.");
      const settled = lifecycles.complete(key, request.requestId, request.action === "resume" && result.id ? { id: result.id } : undefined, request.action === "stop" ? "End requested. Checking status…" : "");
      if (settled && mounted.current && request.action === "resume" && result.id) router.replace({ pathname: "/session/[id]", params: { id: result.id, machine: connectionKey(connection) } });
      if (mounted.current) refresh();
    } catch (error) {
      const refused = request === fresh && error instanceof ApiError && error.status >= 400 && error.status < 500 && (error.status !== 409 || Boolean(error.code) && error.code !== "delivery-uncertain");
      lifecycles.fail(key, request.requestId, refused ? (error as Error).message : `${(error as Error).message}${request === fresh ? "" : " The first attempt is unconfirmed."} Check the session state before retrying. Retry keeps the same request ID.`, refused);
    }
    finally { inFlight.current.delete(request.requestId); if (mounted.current) setSendingId(current => current === request.requestId ? undefined : current); }
  }
  async function archive(archived: boolean) {
    if (!online || record.busy) return;
    setRecord({ busy: "archive", error: "" });
    try {
      await api(connection, `/sessions/${session.id}/archive`, { body: { requestId: Crypto.randomUUID(), archived } });
      if (mounted.current) refresh();
    } catch (error) {
      if (mounted.current) setRecord({ busy: null, error: (error as Error).message });
      return;
    }
    if (mounted.current) setRecord({ busy: null, error: "" });
  }
  async function stillRecorded() {
    try {
      await api(connection, `/sessions/${session.id}`);
      return true;
    } catch (error) {
      return !(error instanceof ApiError && error.status === 404);
    }
  }
  async function remove() {
    if (!online || record.busy) return;
    setRecord({ busy: "delete", error: "" });
    try {
      await api(connection, `/sessions/${session.id}`, { method: "DELETE" });
    } catch (error) {
      const gone = (error instanceof ApiError && error.status === 404) || !(await stillRecorded());
      if (!gone) {
        if (mounted.current) setRecord({ busy: null, error: (error as Error).message });
        return;
      }
    }
    if (!mounted.current) return;
    if (router.canGoBack()) router.back();
    else router.replace({ pathname: "/(tabs)/sessions", params: { machine: connectionKey(connection) } });
  }
  if (role !== "owner") return null;
  const hasActions = running || exited && !session.team || session.resumable && !session.team;
  const required = Boolean(lifecycle.result || pending || (!running && session.resumable && !session.team));
  const show = Boolean(actionsShown && hasActions || required);
  if (!show && !lifecycle.message && !record.error) return null;
  return <View style={s.area}>
    {show ? <View style={s.row}>
      {lifecycle.result ? <Button compact title="Open resumed session" onPress={() => router.replace({ pathname: "/session/[id]", params: { id: lifecycle.result!.id, machine: connectionKey(connection) } })} />
        : pending ? <Button compact title={busy ? "Waiting…" : `Retry ${pending.action === "stop" ? "end" : "resume"}`} secondary disabled={busy || !online || (pending.action === "stop" && !canStop)} onPress={() => void act(pending.action)} />
          : running ? <Button compact title="End session…" glyph="stop" destructive disabled={busy || !canStop} onPress={() => Alert.alert("End this session?", "This stops the agent process. Its recording is kept. Resume is available only when the provider has a saved conversation.", [{ text: "Keep running", style: "cancel" }, { text: "End session", style: "destructive", onPress: () => void act("stop") }])} />
            : <>
              {session.resumable && !session.team ? <Button compact title="Resume session" glyph="play" disabled={busy || !online || Boolean(record.busy)} onPress={() => void act("resume")} /> : null}
              {actionsShown && exited && !session.team ? <>
                <Button compact secondary title={session.archivedAt ? "Unarchive" : "Archive"} busy={record.busy === "archive"} disabled={!online || record.busy !== null} onPress={() => void archive(!session.archivedAt)} />
                <Button compact destructive glyph="bin" title="Delete…" busy={record.busy === "delete"} disabled={!online || record.busy !== null}
                  onPress={() => Alert.alert("Delete this session?", "Removes its recording and chat from this machine. This cannot be undone.", [
                    { text: "Keep", style: "cancel" },
                    { text: "Delete", style: "destructive", onPress: () => void remove() },
                  ])} />
              </> : null}
            </>}
      {pending && lifecycle.message ? <ClearRequest onClear={() => lifecycles.clear(key)} /> : null}
    </View> : null}
    {lifecycle.message ? <Text style={s.note} accessibilityRole="alert">{lifecycle.message}</Text> : null}
    {record.error ? <Text style={s.note} accessibilityRole="alert">{record.error}</Text> : null}
  </View>;
}
const s = StyleSheet.create({
  area: { gap: theme.space.iconGap, marginTop: theme.space.compact },
  row: { flexDirection: "row", flexWrap: "wrap", gap: theme.space.iconGap },
  note: { color: theme.colors.warningInk, ...theme.type.label },
});
