import { useEffect, useRef, useState } from "react";
import {
  KeyboardAvoidingView,
  Platform,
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
    <KeyboardAvoidingView
      behavior={Platform.OS === "ios" ? "padding" : undefined}
      style={s.fill}
    >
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
          <Glyph name="settings" color={theme.colors.forest} size={19} />
          <View style={s.fill}>
            <Text style={s.networkLabel}>Relay and Cloudflare Access</Text>
            {!networkOpen && networkSummary ? <Text style={s.note}>{networkSummary}</Text> : null}
          </View>
          <Glyph name={networkOpen ? "up" : "down"} color={theme.colors.forest} size={15} />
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
          <Glyph name="shield" size={17} color={theme.colors.mutedInk} />
          <Text style={[s.note, s.fill]}>Keys stay in secure storage on this phone. Owners can start and end sessions. Controllers can steer existing sessions.</Text>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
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
  pair: { paddingHorizontal: 24, paddingTop: 12, paddingBottom: 32 },
  top: { minHeight: 48, flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  brand: { fontSize: 23, letterSpacing: -0.8, fontWeight: "700", color: theme.colors.forest },
  hero: { fontSize: 39, lineHeight: 44, fontWeight: "500", color: theme.colors.ink, letterSpacing: -1.1, marginTop: 20, marginBottom: 28 },
  cancel: { minHeight: 48, justifyContent: "center" },
  cancelText: { fontSize: 15, fontWeight: "500", color: theme.colors.forest },
  field: { gap: 7, marginBottom: 18 },
  label: { fontSize: 14, fontWeight: "600", color: theme.colors.ink },
  optional: { fontWeight: "400", color: theme.colors.mutedInk },
  input: { borderWidth: 1, borderColor: theme.colors.fieldRule, borderRadius: theme.radius.control, backgroundColor: theme.colors.white,
    paddingHorizontal: 14, paddingVertical: 12, fontSize: 16, minHeight: 50, color: theme.colors.ink },
  focused: { borderColor: theme.colors.forest },
  dim: { opacity: 0.6 },
  network: { minHeight: 52, flexDirection: "row", alignItems: "center", gap: 10, marginBottom: 16,
    borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.rule, paddingVertical: 8 },
  networkLabel: { color: theme.colors.forest, fontSize: 15, fontWeight: "600" },
  details: { marginBottom: 20, gap: 4 },
  note: { fontSize: 13, lineHeight: 19, color: theme.colors.mutedInk },
  error: { color: theme.colors.error, fontSize: 14, lineHeight: 20, marginBottom: 14 },
  privacy: { flexDirection: "row", gap: 8, marginTop: 18, alignItems: "flex-start" },
});
