import { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { acknowledgeHostRestore, declareHostRestore, dismissRestoreNotice, useWitnessPolling, useWitnessState } from "../api/witness";
import { connectionKey } from "../api/client";
import { useConnections } from "../store/connection";
import { theme } from "../theme";

export function AuditAlarmBanner() {
  const insets = useSafeAreaInsets();
  const saved = useConnections();
  const active = saved.profiles.find(profile => connectionKey(profile) === saved.active) ?? null;
  useWitnessPolling(active);
  const witness = useWitnessState(active);
  const [confirmText, setConfirmText] = useState("");
  const [reasonText, setReasonText] = useState("Restored from backup");
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  if (!active || !witness) return null;
  const alarm = witness.alarm;
  const storageError = witness.storageError;
  const verificationFailed = witness.verificationFailed === true;
  const prompt = witness.restorePrompt;
  const notice = witness.restoreNotice;
  if (!alarm && !storageError && !verificationFailed && !prompt && !notice) return null;

  const submitDeclare = async () => {
    setBusy(true);
    setErrorText(null);
    try {
      await declareHostRestore(active, reasonText);
      setExpanded(false);
    } catch {
      setErrorText("Could not declare restore on this host.");
    } finally {
      setBusy(false);
    }
  };

  const submitAck = async () => {
    if (!prompt || confirmText.trim() !== "restored-from-backup") return;
    setBusy(true);
    setErrorText(null);
    try {
      await acknowledgeHostRestore(active, prompt.summary.restoreId);
      setConfirmText("");
      setExpanded(false);
    } catch {
      setErrorText("Could not acknowledge restore on this host.");
    } finally {
      setBusy(false);
    }
  };

  if (!alarm && !storageError && !verificationFailed && !prompt && notice) {
    return (
      <View style={[styles.noticeContainer, { paddingTop: Math.max(insets.top, theme.space.compact) }]}>
        <Text style={styles.title}>Host restored from backup</Text>
        <Text style={styles.body}>
          {`Reason: ${notice.summary.reason}. Base seq ${notice.summary.base.seq}, lost rows ${notice.lostRows}.`}
        </Text>
        <Pressable onPress={() => dismissRestoreNotice(active)} style={styles.toggle}>
          <Text style={styles.noticeToggleText}>Dismiss</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <View style={[styles.container, { paddingTop: Math.max(insets.top, theme.space.compact) }]}>
      <Text style={styles.title}>
        {alarm
          ? `Host audit alarm: ${alarm.code}`
          : storageError
            ? "Host audit witness storage error"
            : verificationFailed
              ? "Host audit history unverified"
              : "Host restore awaiting acknowledgment"}
      </Text>
      <Text style={styles.body}>
        {alarm
          ? `Checkpoint verification failed for ${active.label ?? active.url}. Halt controls stay available.`
          : storageError
            ? `Audit witness storage failed (${storageError}). Halt controls stay available.`
            : verificationFailed
              ? `Could not verify the signed audit checkpoint for ${active.label ?? active.url}. Halt controls stay available.`
              : `Reason: ${prompt!.summary.reason}. Base seq ${prompt!.summary.base.seq}, lost rows ${prompt!.lostRows}.`}
      </Text>
      {alarm && prompt ? (
        <Text style={styles.body}>
          {`Pending restore declaration: ${prompt.summary.reason} (base seq ${prompt.summary.base.seq}, lost rows ${prompt.lostRows}).`}
        </Text>
      ) : null}
      {alarm || prompt ? (
        <Pressable onPress={() => setExpanded(value => !value)} style={styles.toggle}>
          <Text style={styles.toggleText}>
            {prompt ? "Acknowledge restore" : "This host was restored from a backup"}
          </Text>
        </Pressable>
      ) : null}
      {expanded && prompt ? (
        <View style={styles.form}>
          <Text style={styles.hint}>Type restored-from-backup to confirm.</Text>
          <TextInput
            style={styles.input}
            value={confirmText}
            onChangeText={setConfirmText}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder="restored-from-backup"
            placeholderTextColor={theme.colors.placeholder}
          />
          <Pressable
            disabled={busy || confirmText.trim() !== "restored-from-backup"}
            onPress={() => { void submitAck(); }}
            style={styles.button}
          >
            <Text style={styles.buttonText}>{busy ? "Confirming..." : "Confirm restore"}</Text>
          </Pressable>
        </View>
      ) : null}
      {expanded && alarm && !prompt ? (
        <View style={styles.form}>
          <TextInput
            style={styles.input}
            value={reasonText}
            onChangeText={setReasonText}
            placeholder="Restore reason"
            placeholderTextColor={theme.colors.placeholder}
          />
          <Pressable disabled={busy} onPress={() => { void submitDeclare(); }} style={styles.button}>
            <Text style={styles.buttonText}>{busy ? "Declaring..." : "Declare backup restore"}</Text>
          </Pressable>
        </View>
      ) : null}
      {errorText ? <Text style={styles.error}>{errorText}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    width: "100%",
    backgroundColor: theme.colors.error,
    paddingHorizontal: theme.space.inset,
    paddingBottom: theme.space.compact,
    gap: theme.space.compact,
  },
  noticeContainer: {
    width: "100%",
    backgroundColor: theme.colors.ink,
    paddingHorizontal: theme.space.inset,
    paddingBottom: theme.space.compact,
    gap: theme.space.compact,
  },
  noticeToggleText: {
    color: theme.colors.ink,
    fontSize: theme.type.caption.fontSize,
    fontWeight: "600",
  },
  title: {
    color: theme.colors.white,
    fontSize: theme.type.compact.fontSize,
    lineHeight: theme.type.compact.lineHeight,
    fontWeight: "700",
  },
  body: {
    color: theme.colors.white,
    fontSize: theme.type.caption.fontSize,
    lineHeight: theme.type.caption.lineHeight,
  },
  toggle: {
    alignSelf: "flex-start",
    paddingVertical: theme.space.iconGap,
    paddingHorizontal: theme.space.iconInset,
    borderRadius: theme.radius.control,
    backgroundColor: theme.colors.paper,
  },
  toggleText: {
    color: theme.colors.error,
    fontSize: theme.type.caption.fontSize,
    fontWeight: "600",
  },
  form: {
    gap: theme.space.compact,
    paddingTop: theme.space.tight,
  },
  hint: {
    color: theme.colors.white,
    fontSize: theme.type.caption.fontSize,
  },
  input: {
    backgroundColor: theme.colors.paper,
    color: theme.colors.ink,
    borderRadius: theme.radius.control,
    paddingHorizontal: theme.space.iconInset,
    paddingVertical: theme.space.compact,
    fontSize: theme.type.caption.fontSize,
  },
  button: {
    alignSelf: "flex-start",
    backgroundColor: theme.colors.ink,
    paddingVertical: theme.space.compact,
    paddingHorizontal: theme.space.row,
    borderRadius: theme.radius.control,
  },
  buttonText: {
    color: theme.colors.white,
    fontSize: theme.type.caption.fontSize,
    fontWeight: "600",
  },
  error: {
    color: theme.colors.warningSurface,
    fontSize: theme.type.caption.fontSize,
  },
});
