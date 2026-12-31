import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { View } from "./mobile-feed-native";

export * from "./mobile-feed-native";
export { default } from "./mobile-feed-native";
export { Alert } from "./mobile-queue-answer-native";

export const Defs = "defs", Marker = "marker", G = "g";
export const Keyboard = { dismiss() {}, addListener: () => ({ remove() {} }) };
export const Linking = { openURL: async () => {} };
export const AccessibilityInfo = { isReduceMotionEnabled: async () => true, addEventListener: () => ({ remove() {} }) };
export const useWindowDimensions = () => ({ width: 360, height: 780, fontScale: 1 });
export const useDictation = () => ({});
export const Animated = {
  View,
  Value: class { setValue() {} interpolate() { return 0; } },
  spring: () => ({ start() {} }),
};
export const PanResponder = { create: () => ({ panHandlers: {} }) };
export const CryptoDigestAlgorithm = { SHA256: "SHA-256" };
export async function digestStringAsync(algorithm: string, value: string) {
  const digest = await crypto.subtle.digest(algorithm, new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export const SafeAreaView = View;
export const connection = { id: "studio", url: location.origin, token: "fixture" };
let selected = connection;
const selections = new Set<() => void>();
function watchSelection(changed: () => void) {
  selections.add(changed);
  return () => { selections.delete(changed); };
}
Object.assign(window, { selectMachine(id: string) {
  selected = id === connection.id ? connection : { ...connection, id, url: `${location.origin}/${id}` };
  for (const changed of selections) changed();
} });
export const useSharedMachine = () => ({ connection: useSyncExternalStore(watchSelection, () => selected), loaded: true });

type Target = { pathname: string; params: Record<string, string> };
type Screen = { url: URL; focused: boolean; push: (target: Target) => void };
const Route = createContext<Screen | null>(null);

export function Stack({ render }: { render: (path: string) => ReactNode }) {
  const [pages, setPages] = useState(() => [new URL(location.href)]);
  useEffect(() => {
    const pop = () => setPages(previous => previous.slice(0, -1));
    window.addEventListener("popstate", pop);
    return () => window.removeEventListener("popstate", pop);
  }, []);
  function push({ pathname, params }: Target) {
    const path = pathname.replace("[id]", encodeURIComponent(params.id));
    const url = new URL(`${path}?${new URLSearchParams(params)}`, location.origin);
    history.pushState({}, "", url);
    setPages(previous => [...previous, url]);
  }
  return pages.map((url, index) => {
    const focused = index === pages.length - 1;
    return <Route.Provider key={index} value={{ url, focused, push }}>
      <div hidden={!focused}>{render(url.pathname)}</div>
    </Route.Provider>;
  });
}

export function useLocalSearchParams() {
  return Object.fromEntries(useContext(Route)!.url.searchParams);
}

export function useIsFocused() {
  return useContext(Route)!.focused;
}

export function useRouter() {
  const { push } = useContext(Route)!;
  return { push, replace: push, canGoBack: () => true, back: () => history.back() };
}
