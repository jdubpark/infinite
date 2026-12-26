import { Children, useLayoutEffect, useRef, type ReactNode } from "react";
import { Alert, ScrollView, StyleSheet, View, type ViewStyle } from "react-native";
import { Button } from "../../components/Button";
import { FloatingNotice } from "../../components/FloatingNotice";
import { theme } from "../../theme";
import type { useAnswer } from "./useAnswer";
import type { SessionControlHandle } from "./useSessionControl";
import type { useSteering } from "./useSteering";

export function SessionDock({ control, steering, answering, canSend, send, style, notices, children }: {
  control: Pick<SessionControlHandle, "message" | "dismiss">;
  steering: ReturnType<typeof useSteering>;
  answering?: Pick<ReturnType<typeof useAnswer>, "notice" | "dismissNotice">;
  canSend: boolean;
  send: () => void;
  style: ViewStyle;
  notices?: ReactNode;
  children: ReactNode;
}) {
  const scroll = useRef<ScrollView>(null);
  const pending = steering.pending && !steering.busy;
  const notice = answering?.notice;
  const warning = notice || control.message || steering.error;
  const message = warning || steering.receipt;
  const dismiss = notice ? answering?.dismissNotice : control.message ? control.dismiss
    : steering.error || steering.receipt ? steering.dismissStatus : undefined;

  const kind = notice ? "warning" : control.message || steering.error ? "error" : pending ? "warning" : "success";

  useLayoutEffect(() => {
    if (warning || pending) scroll.current?.scrollTo({ y: 0, animated: false });
    else if (steering.receipt) scroll.current?.scrollToEnd({ animated: false });
  }, [warning, pending, steering.receipt]);

  if (!message && !pending && !notices && !Children.toArray(children).length) return null;
  return <ScrollView ref={scroll} style={style} scrollsToTop={false} keyboardShouldPersistTaps="handled">
    <FloatingNotice position="inline" message={message} onDismiss={dismiss}
      accessibilityRole={notice ? "alert" : undefined} kind={kind} />
    {pending ? <>
      <FloatingNotice position="inline" accessibilityRole="alert" message="Delivery is unconfirmed. Retry sends the same input." />
      <View style={s.actions}>
        <Button compact title="Retry" disabled={!canSend} onPress={send} />
        <Button compact title="Clear…" secondary onPress={() => Alert.alert("Clear the unconfirmed delivery?", "The host may have received it. Clearing only forgets the request on this phone.", [
          { text: "Keep pending", style: "cancel" },
          { text: "Clear", style: "destructive", onPress: steering.clearPending },
        ])} />
      </View>
    </> : null}
    {children}
    {notices}
  </ScrollView>;
}

const s = StyleSheet.create({
  actions: { flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: theme.space.iconGap, paddingHorizontal: theme.space.inset, paddingBottom: theme.space.compact, backgroundColor: theme.colors.warningSurface },
});
