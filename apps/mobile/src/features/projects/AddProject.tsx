import { useEffect, useRef, useState } from "react";
import { Linking, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { useRouter } from "expo-router";
import { api, ApiError, type Connection } from "../../api/client";
import { Button } from "../../components/Button";
import { TopBar } from "../../components/Glass";
import { theme } from "../../theme";
import { t } from "../teams/parts";
import { addUntilReady, GITHUB_ACCESS_URL, GITHUB_NEW_URL, repositoryFrom, type AddProjectReply } from "./addProject";

export function AddProject({ connection }: { connection: Connection }) {
  const router = useRouter();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [needsAccess, setNeedsAccess] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const repository = repositoryFrom(text);

  async function add() {
    if (!repository || busy) return;
    setBusy(true); setMessage(null); setNeedsAccess(false);
    try {
      const added = await addUntilReady(
        () => api<AddProjectReply>(connection, "/projects", { method: "POST", body: { repository }, timeoutMs: 40000 }),
        { wait: () => new Promise(resolve => setTimeout(resolve, 1500)), active: () => active.current },
      );
      if (added && active.current) router.back();
    } catch (error) {
      if (!active.current) return;
      const code = error instanceof ApiError ? error.code : undefined;
      setNeedsAccess(code === "github-access-required");
      setMessage(code === "github-access-required" ? `This machine cannot read ${repository}. Check the name, or give its GitHub App access, then add it again.`
        : code === "route-not-found" || code === "remote-endpoint-denied" ? "Update this machine to add projects from the phone."
          : (error as Error).message);
    } finally {
      if (active.current) setBusy(false);
    }
  }

  return <View style={s.fill}>
    <TopBar backLabel="Projects" onBack={() => router.back()} />
    <ScrollView style={s.fill} contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
      <Text style={s.title} accessibilityRole="header">Add project</Text>
      <Text style={s.label}>GitHub repository</Text>
      <TextInput accessibilityLabel="GitHub repository" value={text} onChangeText={setText} editable={!busy} autoFocus autoCapitalize="none" autoCorrect={false}
        keyboardType="url" returnKeyType="done" onSubmitEditing={() => void add()} placeholder="owner/repository or link" placeholderTextColor={theme.colors.placeholder} style={t.input} />
      <Text style={s.note}>The machine clones the repository, finds its setup and check commands, and follows its default branch.</Text>
      <Button title={busy ? "Adding" : "Add project"} busy={busy} disabled={!repository || busy} onPress={() => void add()} />
      {message ? <Text accessibilityLiveRegion="polite" style={s.message}>{message}</Text> : null}
      {needsAccess ? <Button secondary title="Open GitHub App access" onPress={() => void Linking.openURL(GITHUB_ACCESS_URL)} /> : null}
      <Button secondary title="Create a repository on GitHub" disabled={busy} onPress={() => void Linking.openURL(GITHUB_NEW_URL)} />
    </ScrollView>
  </View>;
}

const s = StyleSheet.create({
  fill: { flex: 1, backgroundColor: theme.colors.paper },
  content: { paddingHorizontal: theme.space.inset, paddingBottom: theme.space.section, gap: theme.space.row },
  title: { ...theme.type.screen, fontWeight: "700", color: theme.colors.ink, marginTop: theme.space.tight },
  label: { ...theme.type.compact, fontWeight: "600", color: theme.colors.ink },
  note: { ...theme.type.caption, color: theme.colors.mutedInk },
  message: { ...theme.type.label, color: theme.colors.error },
});
