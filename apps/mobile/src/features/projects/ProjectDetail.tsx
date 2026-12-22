import { useState } from "react";
import { ActivityIndicator, Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { useRouter } from "expo-router";
import * as Crypto from "expo-crypto";
import { api, ApiError, type Connection, type Me, type ProjectGroup, type ProjectGroupCheckout, type ProjectGroupList, type ProjectGroupUpdateRequest } from "../../api/client";
import { usePoll } from "../../api/usePoll";
import { Button } from "../../components/Button";
import { Chip, LiveStatus, TopBar } from "../../components/Glass";
import { Glyph } from "../../components/Icon";
import { Section, t } from "../teams/parts";
import { HaltBanner } from "../halt/HaltBanner";
import { theme } from "../../theme";

const STALE_MESSAGE = "This project changed. Try again.";

export function ProjectDetail({ connection, id }: { connection: Connection; id: string }) {
  const router = useRouter();
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const poll = usePoll(async () => {
    const [list, me] = await Promise.all([api<ProjectGroupList>(connection, "/project-groups"), api<Me>(connection, "/me")]);
    return { group: list.groups.find(candidate => candidate.id === id) ?? null, me };
  }, 5000, [connection, id]);
  const group = poll.data?.group ?? null;
  const owner = poll.data?.me.role === "owner";

  async function change(body: Omit<ProjectGroupUpdateRequest, "requestId" | "revision">): Promise<boolean> {
    if (!group || busy) return false;
    setBusy(true);
    try {
      await api(connection, `/project-groups/${encodeURIComponent(group.id)}`, {
        method: "PUT", body: { requestId: Crypto.randomUUID(), revision: group.revision, ...body },
      });
      setMessage(null);
      poll.refresh();
      return true;
    } catch (error) {
      if (error instanceof ApiError && error.code === "stale-project-group-revision") {
        setMessage(STALE_MESSAGE);
        poll.refresh();
      } else {
        setMessage((error as Error).message);
      }
      return false;
    } finally {
      setBusy(false);
    }
  }

  function remove(current: ProjectGroup) {
    if (busy) return;
    Alert.alert(`Remove ${current.name}?`, "Its checkouts fold back into repository projects.", [
      { text: "Keep", style: "cancel" },
      { text: "Remove", style: "destructive", onPress: () => void removeNow(current) },
    ]);
  }

  async function removeNow(current: ProjectGroup) {
    setBusy(true);
    try {
      await api(connection, `/project-groups/${encodeURIComponent(current.id)}`, {
        method: "DELETE", body: { requestId: Crypto.randomUUID(), revision: current.revision },
      });
      router.back();
    } catch (error) {
      if (error instanceof ApiError && error.code === "stale-project-group-revision") {
        setMessage(STALE_MESSAGE);
        poll.refresh();
      } else {
        setMessage((error as Error).message);
      }
    } finally {
      setBusy(false);
    }
  }

  function moveOrPrimary(current: ProjectGroup, checkout: ProjectGroupCheckout) {
    if (!owner || busy) return;
    Alert.alert(checkout.name, undefined, [
      ...(checkout.primary ? [] : [{ text: "Make primary", onPress: () => void change({ primary: [checkout.projectId] }) }]),
      {
        text: "Move to its own project",
        onPress: () => void change({
          repos: current.repos.flatMap(repo => repo.checkouts.map(item => item.projectId)).filter(projectId => projectId !== checkout.projectId),
        }),
      },
      { text: "Cancel", style: "cancel" },
    ]);
  }

  const top = <TopBar backLabel="Projects" onBack={() => router.back()} right={<LiveStatus online={poll.online} loading={poll.loading} stale={poll.stale} seen={poll.seen} />} />;
  if (!poll.data && poll.loading) return <View style={s.fill}>{top}<ActivityIndicator style={s.loading} color={theme.colors.forest} /></View>;
  if (!group) return <View style={s.fill}>
    {top}
    <View style={s.empty}>
      <Text style={s.note}>{poll.data ? "Project no longer available." : "Could not load the project."}</Text>
      <Button secondary title="Retry" onPress={poll.refresh} />
    </View>
  </View>;

  const name = draft ?? group.name;
  const trimmed = name.trim();
  const canSave = owner && draft !== null && trimmed.length > 0 && trimmed !== group.name && !busy;
  const checkouts = group.repos.flatMap(repo => repo.checkouts);

  return <View style={s.fill}>
    {top}
    <ScrollView style={s.fill} contentContainerStyle={s.content} keyboardShouldPersistTaps="handled"
      refreshControl={<RefreshControl refreshing={poll.refreshing} onRefresh={poll.refresh} tintColor={theme.colors.forest} colors={[theme.colors.forest]} />}>
      <Text accessibilityRole="header" style={t.title}>{group.name}</Text>
      {group.hidden ? <Text style={s.note}>Hidden</Text> : null}
      {poll.stale ? <Text style={s.note}>Offline · last received project</Text> : null}
      {!owner ? <Text style={s.note}>View only</Text> : null}
      <HaltBanner connection={connection} place={{ projectIds: checkouts.map(checkout => checkout.projectId) }} names={id => checkouts.find(checkout => checkout.projectId === id)?.name} style={s.halt} />
      {owner ? <Section title="Name">
        <TextInput accessibilityLabel="Project name" value={name} onChangeText={setDraft} editable={owner && !busy} maxLength={100}
          placeholderTextColor={theme.colors.placeholder} style={t.input} />
        <View style={s.actions}>
          <Button compact secondary title="Save" disabled={!canSave} onPress={() => { void change({ name: trimmed }).then(saved => { if (saved) setDraft(null); }); }} />
        </View>
      </Section> : null}

      {group.repos.map(repo => <Section key={repo.projectId} title={group.repos.length > 1 || repo.name !== group.name ? repo.name : "Checkouts"}>
        {[...repo.checkouts].sort((a, b) => Number(b.primary) - Number(a.primary)).map(checkout => {
          const movable = owner && (!checkout.primary || group.repos.reduce((count, item) => count + item.checkouts.length, 0) > 1);
          const body = <>
            <View style={s.checkoutMain}>
              <View style={s.checkoutHead}>
                <Text style={s.checkoutName}>{checkout.name}</Text>
                {checkout.primary ? <Chip label="Primary" /> : null}
              </View>
              <Text style={t.mono} selectable>{checkout.path}</Text>
            </View>
            {movable ? <Glyph name="forward" size={12} color={theme.colors.mutedInk} /> : null}
          </>;
          return movable
            ? <Pressable key={checkout.projectId} accessibilityRole="button" accessibilityLabel={`${checkout.name}${checkout.primary ? ", primary checkout" : ""}, ${checkout.path}, options`}
                onPress={() => moveOrPrimary(group, checkout)} style={({ pressed }) => [s.checkout, pressed && s.pressed]}>{body}</Pressable>
            : <View key={checkout.projectId} style={s.checkout}>{body}</View>;
        })}
      </Section>)}

      {owner ? <View style={s.actions}>
        <Button secondary title={group.hidden ? "Show project" : "Hide project"} disabled={busy} onPress={() => void change({ hidden: !group.hidden })} />
        {group.kind === "owner" ? <Button secondary destructive title="Remove project" disabled={busy} onPress={() => remove(group)} /> : null}
      </View> : null}

      {message ? <Text accessibilityLiveRegion="polite" style={s.message}>{message}</Text> : null}
    </ScrollView>
  </View>;
}

const s = StyleSheet.create({
  fill: { flex: 1, backgroundColor: theme.colors.paper },
  content: { paddingHorizontal: 16, paddingBottom: 32 },
  halt: { marginTop: 8 },
  loading: { marginTop: 100 },
  empty: { alignItems: "center", gap: 8, padding: 24 },
  actions: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "flex-end", gap: 8, marginTop: 12 },
  checkout: { minHeight: 56, flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule },
  checkoutMain: { flex: 1, minWidth: 0, gap: 4 },
  pressed: { backgroundColor: theme.colors.secondarySurface },
  checkoutHead: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 },
  checkoutName: { flexShrink: 1, fontSize: 15, fontWeight: "600", color: theme.colors.ink },
  note: { marginTop: 6, fontSize: 13, lineHeight: 18, color: theme.colors.mutedInk },
  message: { marginVertical: 8, fontSize: 12, lineHeight: 17, color: theme.colors.error },
});
