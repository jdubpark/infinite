import { useEffect, useRef, useState } from "react";
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type TextInputProps,
} from "react-native";
import { api, type Connection, type Me } from "../../api/client";
import { saveConnection } from "../../store/connection";
import { Button } from "../../components/Button";
import { Glyph } from "../../components/Icon";
import { theme } from "../../theme";

export function Pair({
  onPaired,
  initialError = "",
  onCancel,
}: {
  onPaired: (connection: Connection) => void;
  initialError?: string;
  onCancel?: () => void;
}) {
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [label, setLabel] = useState("");
  const [relayMachine, setRelayMachine] = useState("");
  const [accessId, setAccessId] = useState("");
  const [accessSecret, setAccessSecret] = useState("");
  const [networkOpen, setNetworkOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(initialError);
  const networkSummary = [
    relayMachine.trim() && "Relay ID set",
    (accessId.trim() || accessSecret.trim()) && (accessId.trim() && accessSecret.trim() ? "Access credentials set" : "Access credentials incomplete"),
  ].filter(Boolean).join(" · ");
  async function pair() {
    setBusy(true);
    setError("");
    try {
      let endpoint: URL;
      try { endpoint = new URL(url.trim()); }
      catch { throw new Error("Enter a full address starting with https://."); }
      const local =
        __DEV__ &&
        ["127.0.0.1", "localhost", "10.0.2.2"].includes(endpoint.hostname) &&
        endpoint.protocol === "http:";
      if (
        (!local && endpoint.protocol !== "https:") ||
        endpoint.username ||
        endpoint.password ||
        endpoint.pathname !== "/" ||
        endpoint.search ||
        endpoint.hash
      )
        throw new Error("Enter the HTTPS address without a path or sign-in details.");
      if (Boolean(accessId.trim()) !== Boolean(accessSecret.trim())) {
        setNetworkOpen(true);
        throw new Error("Enter both the Access client ID and secret, or clear both.");
      }
      const next: Connection = {
        url: endpoint.origin,
        token: token.trim(),
        ...(relayMachine.trim() ? { relay: { machineId: relayMachine.trim() } } : {}),
        ...(accessId.trim() ? { access: { clientId: accessId.trim(), clientSecret: accessSecret.trim() } } : {}),
      };
      const me = await api<Me>(next, "/me");
      if (!mounted.current) return;
      const saved = await saveConnection({ ...next, id: me.machine?.id, machineId: me.machine?.id, label: label.trim() || me.machine?.label || endpoint.hostname });
      setToken("");
      setAccessSecret("");
      if (mounted.current) onPaired(saved);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <View style={s.fill}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={s.pair}
      >
        <View style={s.top}>
          <Text style={s.brand}>infinite</Text>
          {onCancel ? <Pressable accessibilityRole="button" accessibilityLabel="Back to machines" onPress={onCancel} disabled={busy}
            style={({ pressed }) => [s.cancel, (busy || pressed) && s.dim]}>
            <Text style={s.cancelText}>Cancel</Text>
          </Pressable> : null}
        </View>
        <Text accessibilityRole="header" style={s.hero}>Connect a machine</Text>
        <Field label="Host or relay address" autoCapitalize="none" keyboardType="url" value={url}
          placeholder="https://host.example.com" onChangeText={setUrl} editable={!busy} />
        <Field label="Device key" value={token} onChangeText={setToken} secureTextEntry autoCapitalize="none" editable={!busy} />
        <Field label="Machine name" optional value={label} onChangeText={setLabel} maxLength={80} editable={!busy} />
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: networkOpen }} disabled={busy}
          onPress={() => setNetworkOpen(value => !value)} style={({ pressed }) => [s.network, pressed && s.dim]}>
          <Glyph name="settings" color={theme.colors.forest} size={theme.icon.action} />
          <View style={s.fill}>
            <Text style={s.networkLabel}>Relay and Cloudflare Access</Text>
            {!networkOpen && networkSummary ? <Text style={s.note}>{networkSummary}</Text> : null}
          </View>
          <Glyph name={networkOpen ? "up" : "down"} color={theme.colors.forest} size={theme.icon.small} />
        </Pressable>
        {networkOpen ? <View style={s.details}>
          <Text style={s.note}>For a relay, enter the machine ID. Add both credentials only if the relay uses Cloudflare Access.</Text>
          <Field label="Relay machine ID" value={relayMachine} onChangeText={setRelayMachine} autoCapitalize="none" editable={!busy} />
          <Field label="Access client ID" value={accessId} onChangeText={setAccessId} autoCapitalize="none" editable={!busy} />
          <Field label="Access client secret" value={accessSecret} onChangeText={setAccessSecret} secureTextEntry autoCapitalize="none" editable={!busy} />
          <Text style={s.note}>Relay traffic is encrypted between this phone and the machine. The Access token only grants access through Cloudflare.</Text>
        </View> : null}
        {error ? <Text accessibilityRole="alert" style={s.error}>{error}</Text> : null}
        <Button title={busy ? "Connecting…" : "Connect"} glyph="link" busy={busy}
          disabled={busy || !url.trim() || !token.trim()} onPress={pair} />
        <View style={s.privacy}>
          <Glyph name="shield" size={theme.icon.small} color={theme.colors.mutedInk} />
          <Text style={[s.note, s.fill]}>Keys stay in secure storage on this phone. Owners can start and end sessions. Controllers can steer existing sessions.</Text>
        </View>
      </ScrollView>
    </View>
  );
}

function Field({ label, optional, ...props }: TextInputProps & { label: string; optional?: boolean }) {
  const [focused, setFocused] = useState(false);
  return <View style={s.field}>
    <Text style={s.label}>{label}{optional ? <Text style={s.optional}> (optional)</Text> : null}</Text>
    <TextInput {...props} accessibilityLabel={optional ? `${label}, optional` : label}
      autoCorrect={false} placeholderTextColor={theme.colors.placeholder} selectionColor={theme.colors.forest}
      onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} style={[s.input, focused && s.focused]} />
  </View>;
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  pair: { paddingHorizontal: theme.space.section, paddingTop: theme.space.row, paddingBottom: theme.space.block },
  top: { minHeight: theme.size.target, flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  brand: { ...theme.type.title, fontWeight: "700", color: theme.colors.forest },
  hero: { ...theme.type.large, fontWeight: "500", color: theme.colors.ink, marginTop: theme.space.group, marginBottom: theme.space.roomy },
  cancel: { minWidth: theme.size.target, minHeight: theme.size.target, justifyContent: "center", alignItems: "center" },
  cancelText: { ...theme.type.compact, fontWeight: "500", color: theme.colors.forest },
  field: { gap: theme.space.compact, marginBottom: theme.space.group },
  label: { ...theme.type.compact, fontWeight: "600", color: theme.colors.ink },
  optional: { fontWeight: "400", color: theme.colors.mutedInk },
  input: { borderWidth: theme.stroke.thin, borderColor: theme.colors.fieldRule, borderRadius: theme.radius.control, backgroundColor: theme.colors.white,
    paddingHorizontal: theme.space.inset, paddingVertical: theme.space.row, ...theme.type.body, minHeight: theme.size.field, color: theme.colors.ink },
  focused: { borderColor: theme.colors.forest },
  dim: { opacity: 0.6 },
  network: { minHeight: theme.size.field, flexDirection: "row", alignItems: "center", gap: theme.space.compact, marginBottom: theme.space.inset,
    borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.rule, paddingVertical: theme.space.compact },
  networkLabel: { color: theme.colors.forest, ...theme.type.compact, fontWeight: "600" },
  details: { marginBottom: theme.space.group, gap: theme.space.tight },
  note: { ...theme.type.label, color: theme.colors.mutedInk },
  error: { color: theme.colors.error, ...theme.type.compact, marginBottom: theme.space.inset },
  privacy: { flexDirection: "row", gap: theme.space.compact, marginTop: theme.space.group, alignItems: "flex-start" },
});
