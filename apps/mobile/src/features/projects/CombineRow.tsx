import { useEffect, useRef, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import * as Crypto from "expo-crypto";
import { api, type Connection, type ProjectGroup, type ProjectGroupSuggestion } from "../../api/client";
import { Button } from "../../components/Button";
import { theme } from "../../theme";
import { combineLabel } from "./model";

export function CombineRow({ connection, suggestion, groups, onCombined, onError }: {
  connection: Connection; suggestion: ProjectGroupSuggestion; groups: ProjectGroup[];
  onCombined: () => void; onError: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  async function combine() {
    if (busy) return;
    setBusy(true);
    try {
      await api(connection, "/project-groups", { method: "POST", body: { requestId: Crypto.randomUUID(), name: suggestion.name, repos: suggestion.repos } });
      onCombined();
    } catch (error) {
      onError((error as Error).message);
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  return <View style={s.row}>
    <Text style={s.label}>{combineLabel(suggestion, groups).replace(/^Combine /, "")}</Text>
    <Button secondary title="Combine" accessibilityLabel={combineLabel(suggestion, groups)} busy={busy} disabled={busy} onPress={() => void combine()} />
  </View>;
}

const s = StyleSheet.create({
  row: { minHeight: theme.size.bar, flexDirection: "row", alignItems: "center", gap: theme.space.compact, paddingVertical: theme.space.compact, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule },
  label: { flex: 1, ...theme.type.compact, color: theme.colors.ink },
});
