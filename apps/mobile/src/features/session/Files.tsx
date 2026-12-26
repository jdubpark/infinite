import { useEffect, useRef, useState } from "react";
import { Image, StyleSheet, Text, TextInput, View } from "react-native";
import { api, type Connection, type ProjectFile } from "../../api/client";
import { Button } from "../../components/Button";
import { theme } from "../../theme";

export function Files({ connection, id, online }: { connection: Connection; id: string; online: boolean }) {
  const [path, setPath] = useState("");
  const [file, setFile] = useState<ProjectFile | null>(null);
  const [requestedPath, setRequestedPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const revision = useRef(0);
  useEffect(() => () => { revision.current++; }, []);
  async function open() {
    if (!online || busy || !path.trim()) return;
    const current = ++revision.current;
    setRequestedPath(path.trim());
    setBusy(true); setError("");
    try {
      const next = await api<ProjectFile>(connection, `/sessions/${id}/file?path=${encodeURIComponent(path.trim())}`);
      if (current === revision.current) setFile(next);
    } catch (error) { if (current === revision.current) setError((error as Error).message); }
    finally { if (current === revision.current) setBusy(false); }
  }
  return <View style={s.body}>
    <Text style={s.label}>Path from project root</Text>
    <TextInput accessibilityLabel="Project file path" autoCapitalize="none" autoCorrect={false} placeholder="src/index.ts" placeholderTextColor={theme.colors.placeholder} value={path} onChangeText={setPath} style={s.input} onSubmitEditing={() => void open()} />
    <Button busy={busy} glyph="file" title="Open file" disabled={busy || !online || !path.trim()} onPress={() => void open()} />
    {error ? <Text accessibilityRole="alert" style={s.error}>{error}</Text> : null}
    {file ? <View style={busy || file.path !== requestedPath ? s.previewBusy : undefined}>
      <Text style={s.note} selectable>{file.path} · {file.size.toLocaleString()} bytes{!online ? " · cached" : ""}</Text>
      {file.text !== undefined ? <Text selectable style={s.code}>{file.text}</Text> : file.base64 && /^image\/(png|jpeg|gif|webp)$/.test(file.mimeType) ? <Image accessibilityLabel={file.name} source={{ uri: `data:${file.mimeType};base64,${file.base64}` }} style={s.image} resizeMode="contain" /> : <Text style={s.note}>No preview for this file type.</Text>}
    </View> : null}
  </View>;
}
const s = StyleSheet.create({
  body: { gap: theme.space.row, paddingVertical: theme.space.row },
  label: { ...theme.type.compact, fontWeight: "600", color: theme.colors.ink },
  note: { ...theme.type.label, color: theme.colors.mutedInk }, error: { color: theme.colors.error, ...theme.type.label },
  input: { ...theme.type.body, backgroundColor: theme.colors.white, padding: theme.space.row, minHeight: theme.size.target, borderWidth: theme.stroke.thin, borderColor: theme.colors.fieldRule, borderRadius: theme.radius.control, color: theme.colors.ink },
  code: { fontFamily: theme.mono, ...theme.type.label, color: theme.colors.screenInk, backgroundColor: theme.colors.screenSurface, padding: theme.space.inset },
  image: { width: "100%", height: theme.size.preview },
  previewBusy: { opacity: 0.55 },
});
