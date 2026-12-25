import { useEffect } from "react";
import { RemoteError, type RemoteConnection, type RemoteRequestOptions } from "../../packages/remote/src/index";
export { RemoteError, sessionListReader } from "../../packages/remote/src/index";
export { ActivityIndicator, AppState, Platform, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View, useIsFocused, useRouter } from "./mobile-permissions-native";

export const useFocusEffect = (effect: () => void | (() => void)) => useEffect(effect, [effect]);
export const randomUUID = () => crypto.randomUUID();
export const getRandomBytes = (length: number) => crypto.getRandomValues(new Uint8Array(length));
export const WHEN_UNLOCKED_THIS_DEVICE_ONLY = 0;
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
