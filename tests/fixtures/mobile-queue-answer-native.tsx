import { useEffect, useState } from "react";
import { RemoteError, type RemoteConnection, type RemoteRequestOptions } from "../../packages/remote/src/index";
export {
  canonicalOperationId,
  classifyOperationFailure,
  computeOperationDigest,
  evaluateWitnessCheckpoint,
  isOperationTargetKind,
  OperationReconciler,
  prepareOperation,
  RemoteError,
  sessionListReader,
  validateOperationLookup,
  validateOperationResponse,
} from "../../packages/remote/src/index";
export { ActivityIndicator, AppState, Platform, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View, useIsFocused, useRouter } from "./mobile-permissions-native";
export { LiveStatus, TopBar, t } from "./mobile-permissions-native";
export const Keyboard = {
  addListener(name: string, listener: EventListener) {
    window.addEventListener(name, listener);
    return { remove: () => window.removeEventListener(name, listener) };
  },
};
export const useWindowDimensions = () => ({ width: window.innerWidth, height: window.innerHeight, fontScale: 1, scale: 1 });
export function useDictation() {
  const [notice, setNotice] = useState<{ message: string; kind: "error" } | null>(null);
  return {
    available: true, state: "idle", notice, dismiss: () => setNotice(null),
    toggle: () => setNotice({ message: "Dictation stopped. Try again.", kind: "error" }),
  };
}
const Empty = () => null;
export {
  Empty as Chip, Empty as ChoicePicker,
  Empty as Context, Empty as Conversation, Empty as Files, Empty as HaltBanner, Empty as Lifecycle,
};

export function GlassButton({ label, disabled, onPress }: { label: string; disabled?: boolean; onPress: () => void }) {
  return <button aria-label={label} disabled={disabled} onClick={onPress} />;
}

export const useFocusEffect = (effect: () => void | (() => void)) => useEffect(effect, [effect]);
export const randomUUID = () => crypto.randomUUID();
export const getRandomBytes = (length: number) => crypto.getRandomValues(new Uint8Array(length));
export const WHEN_UNLOCKED_THIS_DEVICE_ONLY = 0;
export const scheduleNotificationAsync = async () => "";
const stored = new Map<string, string>();
export const getItemAsync = async (key: string) => stored.get(key) ?? null;
export const setItemAsync = async (key: string, value: string) => {
  await (window as { storageHeld?: Promise<void> }).storageHeld;
  stored.set(key, value);
};
export const deleteItemAsync = async (key: string) => void stored.delete(key);

type AlertButton = { text?: string; style?: string; onPress?: () => void };
export const Alert = {
  alert(title: string, message?: string, buttons: AlertButton[] = []) {
    Object.assign(window, { openAlert: {
      text: [title, message].filter(Boolean).join("\n"),
      press(accept: boolean) {
        Object.assign(window, { openAlert: undefined });
        buttons.find(button => (button.style === "cancel") !== accept)?.onPress?.();
      },
    } });
  },
};

export function TextInput({ value, onChangeText, editable, accessibilityLabel }: {
  value: string; onChangeText: (value: string) => void; editable?: boolean; accessibilityLabel?: string;
}) {
  return <textarea aria-label={accessibilityLabel} disabled={editable === false} value={value} onChange={event => onChangeText(event.target.value)} />;
}

export function createRemoteClient(connection: RemoteConnection) {
  return {
    async openEvents() { return { close() {} }; },
    async request<T>(path: string, init: RemoteRequestOptions = {}): Promise<T> {
      const response = await fetch(`${connection.url}${path.startsWith("/api/") ? path : `/api${path}`}`, {
        method: init.method ?? (init.body === undefined ? "GET" : "POST"),
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        headers: { ...init.headers, "Content-Type": "application/json" },
        signal: init.signal,
      });
      const body = await response.json();
      if (body.code === "device-refused") throw new RemoteError("Refused", 0, undefined, body.code);
      if (!response.ok) throw new RemoteError(body.error ?? "Request failed", response.status, body);
      return body as T;
    },
    close() {},
  };
}
