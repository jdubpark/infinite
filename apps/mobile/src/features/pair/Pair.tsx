import * as Linking from "expo-linking";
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
import { api, upgradeConnectionToV2, type Connection, type Me } from "../../api/client";
import {
  clearPendingEnrollment,
  loadPendingEnrollments,
  saveConnection,
  usePendingEnrollments,
  type PendingEnrollment,
} from "../../store/connection";
import { Button } from "../../components/Button";
import { Glyph } from "../../components/Icon";
import { theme } from "../../theme";
import {
  startMobileEnrollment,
  verifyPendingEnrollment,
  type MobileEnrollmentPhase,
  type MobileEnrollmentSession,
} from "./enrollment";

type PairMode = "enroll" | "manual";

export function Pair({
  onPaired,
  initialError = "",
  initialQrUri,
  onCancel,
}: {
  onPaired: (connection: Connection) => void;
  initialError?: string;
  initialQrUri?: string;
  onCancel?: () => void;
}) {
  const mounted = useRef(true);
  const enrollRef = useRef<MobileEnrollmentSession | null>(null);
  const phaseKindRef = useRef<MobileEnrollmentPhase["kind"]>("idle");
  const savedPending = usePendingEnrollments();
  useEffect(() => {
    mounted.current = true;
    void loadPendingEnrollments().catch(() => {});
    return () => {
      mounted.current = false;
      enrollRef.current?.cancel();
      enrollRef.current = null;
    };
  }, []);
  const [mode, setMode] = useState<PairMode>("enroll");
  const [qrUri, setQrUri] = useState(initialQrUri ?? "");
  const [phase, setPhase] = useState<MobileEnrollmentPhase>({ kind: "idle" });
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [label, setLabel] = useState("");
  const [relayMachine, setRelayMachine] = useState("");
  const [accessId, setAccessId] = useState("");
  const [accessSecret, setAccessSecret] = useState("");
  const [networkOpen, setNetworkOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(initialError);
  useEffect(() => {
    phaseKindRef.current = phase.kind;
  }, [phase.kind]);
  useEffect(() => {
    const applyDeepLink = (link: string | null) => {
      if (!mounted.current || !link || !link.startsWith("infinitepair://") || phaseKindRef.current !== "idle") return;
      setMode("enroll");
      setQrUri(link);
      setError("");
    };
    void Linking.getInitialURL().then(applyDeepLink).catch(() => {});
    const sub = Linking.addEventListener("url", event => applyDeepLink(event.url));
    return () => {
      sub.remove();
    };
  }, []);
  const networkSummary = [
    relayMachine.trim() && "Relay ID set",
    (accessId.trim() || accessSecret.trim()) && (accessId.trim() && accessSecret.trim() ? "Access credentials set" : "Access credentials incomplete"),
  ].filter(Boolean).join(" · ");

  function accessToken() {
    if (Boolean(accessId.trim()) !== Boolean(accessSecret.trim())) {
      setNetworkOpen(true);
      throw new Error("Enter both the Access client ID and secret, or clear both.");
    }
    return accessId.trim() ? { clientId: accessId.trim(), clientSecret: accessSecret.trim() } : undefined;
  }

  function startEnroll() {
    setError("");
    let access;
    try { access = accessToken(); }
    catch (e) { setError((e as Error).message); return; }
    enrollRef.current?.cancel();
    enrollRef.current = startMobileEnrollment({
      qrUri,
      label,
      access,
      onPhase(next) {
        if (!mounted.current) return;
        setPhase(next);
        if (next.kind === "active") {
          setQrUri("");
          setAccessSecret("");
          onPaired(next.connection);
        } else if (next.kind === "error") {
          setError(next.message);
        }
      },
    });
  }

  async function retryVerify(pending: PendingEnrollment) {
    setBusy(true);
    setError("");
    try {
      const result = await verifyPendingEnrollment(pending);
      if (!mounted.current) return;
      if (result.status === "active") {
        setPhase({ kind: "active", connection: result.connection });
        onPaired(result.connection);
      } else if (result.status === "refused") {
        setPhase({ kind: "idle" });
        setError(result.message);
      } else {
        setPhase({ kind: "pending-verify", pending, reason: result.message });
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function discardPending(pending: PendingEnrollment) {
    setBusy(true);
    try {
      await clearPendingEnrollment(pending.id);
      if (mounted.current) {
        setPhase({ kind: "idle" });
        setError("");
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function pairManual() {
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
      const access = accessToken();
      const next: Connection = {
        url: endpoint.origin,
        token: token.trim(),
        ...(relayMachine.trim() ? { relay: { machineId: relayMachine.trim() } } : {}),
        ...(access ? { access } : {}),
      };
      const me = await api<Me>(next, "/me");
      if (!mounted.current) return;
      let saved: Connection = await saveConnection({ ...next, id: me.machine?.id, machineId: me.machine?.id, label: label.trim() || me.machine?.label || endpoint.hostname });
      try {
        saved = await upgradeConnectionToV2(saved, me);
      } catch {}
      setToken("");
      setAccessSecret("");
      if (mounted.current) onPaired(saved);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const ceremonyActive = phase.kind === "waiting-authorizer" || phase.kind === "awaiting-approval" || phase.kind === "committing";
  const persistedPending = phase.kind === "idle" ? savedPending[0] : undefined;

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
        <View style={s.modeRow}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: mode === "enroll" }}
            disabled={busy || ceremonyActive}
            onPress={() => { setMode("enroll"); setError(""); }}
            style={[s.modeTab, mode === "enroll" && s.modeTabActive]}
          >
            <Text style={[s.modeLabel, mode === "enroll" && s.modeLabelActive]}>Pairing code</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: mode === "manual" }}
            disabled={busy || ceremonyActive}
            onPress={() => { setMode("manual"); setError(""); }}
            style={[s.modeTab, mode === "manual" && s.modeTabActive]}
          >
            <Text style={[s.modeLabel, mode === "manual" && s.modeLabelActive]}>Device key</Text>
          </Pressable>
        </View>

        {mode === "enroll" ? (
          <View style={s.enrollSection}>
            {phase.kind === "waiting-authorizer" ? (
              <View style={s.sasCard}>
                <Text style={s.label}>Security code</Text>
                <Text selectable style={s.sasCode}>{phase.sasCode}</Text>
                <Text style={s.note}>Confirm this 6-digit code matches the authorizing device, then approve there first.</Text>
                <Button secondary title="Cancel" onPress={() => enrollRef.current?.cancel()} />
              </View>
            ) : phase.kind === "awaiting-approval" ? (
              <View style={s.sasCard}>
                <Text style={s.label}>Confirm pairing</Text>
                <Text selectable style={s.sasCode}>{phase.sasCode}</Text>
                <Text style={s.note}>Machine: {phase.grant.machineLabel}</Text>
                <Text style={s.note}>Role: {phase.grant.role}</Text>
                {phase.error ? <Text accessibilityRole="alert" style={s.error}>{phase.error}</Text> : null}
                <View style={s.actionRow}>
                  <Button title="Approve" onPress={() => void enrollRef.current?.approve()} />
                  <Button destructive title="Deny" onPress={() => enrollRef.current?.deny()} />
                </View>
              </View>
            ) : phase.kind === "committing" ? (
              <View style={s.sasCard}>
                <Text style={s.label}>Finishing enrollment</Text>
                <Text selectable style={s.sasCode}>{phase.sasCode}</Text>
                <Text style={s.note}>Verifying v2 encrypted channel with {phase.grant.machineLabel}.</Text>
              </View>
            ) : phase.kind === "pending-verify" ? (
              <View style={s.sasCard}>
                <Text style={s.label}>Verification pending</Text>
                <Text style={s.note}>Machine: {phase.pending.expectedMachineLabel}</Text>
                <Text style={s.note}>Role: {phase.pending.expectedRole}</Text>
                <Text style={s.note}>{phase.reason}</Text>
                <View style={s.actionRow}>
                  <Button title="Verify connection" busy={busy} onPress={() => void retryVerify(phase.pending)} />
                  <Button destructive title="Discard" disabled={busy} onPress={() => void discardPending(phase.pending)} />
                </View>
              </View>
            ) : persistedPending ? (
              <View style={s.sasCard}>
                <Text style={s.label}>Pending device enrollment</Text>
                <Text style={s.note}>Machine: {persistedPending.expectedMachineLabel}</Text>
                <Text style={s.note}>Role: {persistedPending.expectedRole}</Text>
                <Text style={s.note}>Verify this enrollment with the host or discard it. Existing paired machines stay intact.</Text>
                {error ? <Text accessibilityRole="alert" style={s.error}>{error}</Text> : null}
                <View style={s.actionRow}>
                  <Button title="Verify connection" busy={busy} onPress={() => void retryVerify(persistedPending)} />
                  <Button destructive title="Discard" disabled={busy} onPress={() => void discardPending(persistedPending)} />
                </View>
              </View>
            ) : (
              <>
                <Text style={s.note}>Scan an infinitepair:// QR code with your phone camera to fill the code automatically, or paste it below.</Text>
                <Field label="Pairing URI (infinitepair://)" autoCapitalize="none" value={qrUri}
                  placeholder="infinitepair://..." onChangeText={setQrUri} editable={!busy} />
                <Field label="Machine name" optional value={label} onChangeText={setLabel} maxLength={80} editable={!busy} />
                <Pressable accessibilityRole="button" accessibilityState={{ expanded: networkOpen }} disabled={busy}
                  onPress={() => setNetworkOpen(value => !value)} style={({ pressed }) => [s.network, pressed && s.dim]}>
                  <Glyph name="settings" color={theme.colors.forest} size={theme.icon.action} />
                  <View style={s.fill}>
                    <Text style={s.networkLabel}>Cloudflare Access (if required)</Text>
                    {!networkOpen && networkSummary ? <Text style={s.note}>{networkSummary}</Text> : null}
                  </View>
                  <Glyph name={networkOpen ? "up" : "down"} color={theme.colors.forest} size={theme.icon.small} />
                </Pressable>
                {networkOpen ? <View style={s.details}>
                  <Field label="Access client ID" value={accessId} onChangeText={setAccessId} autoCapitalize="none" editable={!busy} />
                  <Field label="Access client secret" value={accessSecret} onChangeText={setAccessSecret} secureTextEntry autoCapitalize="none" editable={!busy} />
                </View> : null}
                {error ? <Text accessibilityRole="alert" style={s.error}>{error}</Text> : null}
                <Button title="Start enrollment" glyph="link" disabled={busy || !qrUri.trim()} onPress={startEnroll} />
              </>
            )}
          </View>
        ) : (
          <>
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
              disabled={busy || !url.trim() || !token.trim()} onPress={pairManual} />
          </>
        )}
        <View style={s.privacy}>
          <Glyph name="shield" size={theme.icon.small} color={theme.colors.mutedInk} />
          <Text style={[s.note, s.fill]}>This device generates its own Ed25519 private key in secure storage and never sends a private key over the network.</Text>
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
  hero: { ...theme.type.large, fontWeight: "500", color: theme.colors.ink, marginTop: theme.space.group, marginBottom: theme.space.group },
  modeRow: { flexDirection: "row", gap: theme.space.compact, marginBottom: theme.space.roomy },
  modeTab: {
    flex: 1,
    minHeight: theme.size.target,
    borderRadius: theme.radius.control,
    borderWidth: theme.stroke.thin,
    borderColor: theme.colors.rule,
    backgroundColor: theme.colors.secondarySurface,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: theme.space.inset,
  },
  modeTabActive: { borderColor: theme.colors.forest, backgroundColor: theme.colors.selectedRow },
  modeLabel: { ...theme.type.compact, fontWeight: "600", color: theme.colors.mutedInk },
  modeLabelActive: { color: theme.colors.forest },
  enrollSection: { gap: theme.space.compact },
  sasCard: {
    borderWidth: theme.stroke.thin,
    borderColor: theme.colors.fieldRule,
    borderRadius: theme.radius.panel,
    backgroundColor: theme.colors.white,
    padding: theme.space.inset,
    gap: theme.space.compact,
  },
  sasCode: { ...theme.type.large, fontFamily: theme.mono, fontWeight: "700", color: theme.colors.forest },
  actionRow: { flexDirection: "row", gap: theme.space.compact },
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
