import { Fragment, useEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
export * from "./mobile-queue-answer-native";
export { View as KeyboardAvoidingView } from "./mobile-permissions-native";

export const useSafeAreaInsets = () => ({ top: 0, bottom: 0, left: 0, right: 0 });
export const useWindowDimensions = () => ({
  width: window.innerWidth, height: window.innerHeight, scale: window.devicePixelRatio, fontScale: 1,
});
export const Alert = { alert() {} };
export const maxSpeechInputLength = 4000;
export const getAvailableVoicesAsync = async () => [];
export function speak(text: string, options: { onStart(): void }) {
  document.body.dataset.speech = text;
  options.onStart();
}
export async function stop() {
  delete document.body.dataset.speech;
}
export default "svg";
export const Path = "path";
export const Circle = "circle";
export const Rect = "rect";
export const Ellipse = "ellipse";
export const Line = "line";
export const getItem = (key: string) => localStorage.getItem(key);
export const setItem = (key: string, value: string) => localStorage.setItem(key, value);

function watchScheme(listener: () => void) {
  const query = matchMedia("(prefers-color-scheme: dark)");
  query.addEventListener("change", listener);
  return () => query.removeEventListener("change", listener);
}

export const useColorScheme = () => useSyncExternalStore(watchScheme,
  () => matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");

type Paint = { backgroundColor?: string; color?: string; display?: "none" };

function paint(style: Paint | Paint[] | undefined) {
  const { backgroundColor, color, display } = Object.assign({}, ...[style].flat().filter(Boolean));
  return { backgroundColor, color, display };
}

export function View({ children, style, accessible, accessibilityLabel }: { children?: ReactNode; style?: Paint | Paint[]; accessible?: boolean; accessibilityLabel?: string }) {
  return <div style={paint(style)} aria-label={accessible ? accessibilityLabel : undefined}>{children}</div>;
}

export function Modal({ visible, children, onDismiss }: { visible: boolean; children: ReactNode; onDismiss?: () => void }) {
  const wasVisible = useRef(visible);
  useEffect(() => {
    const closed = wasVisible.current && !visible;
    wasVisible.current = visible;
    if (closed) onDismiss?.();
  }, [visible, onDismiss]);
  return visible ? <section role="dialog">{children}</section> : null;
}
export function Text({ children, accessibilityRole, style }: { children: ReactNode; accessibilityRole?: string; style?: Paint | Paint[] }) {
  return <span style={paint(style)} role={accessibilityRole === "header" ? "heading" : accessibilityRole}>{children}</span>;
}
export function Pressable({ children, accessibilityLabel, accessibilityRole, accessibilityState, disabled, onPress }: {
  accessibilityState?: { selected?: boolean; expanded?: boolean };
  children: ReactNode; accessibilityLabel?: string; accessibilityRole?: string; disabled?: boolean; onPress?: () => void;
}) {
  return <button aria-pressed={accessibilityRole === "button" ? accessibilityState?.selected : undefined}
    aria-selected={accessibilityRole === "tab" ? accessibilityState?.selected : undefined}
    aria-expanded={accessibilityState?.expanded} aria-label={accessibilityLabel} role={accessibilityRole} disabled={disabled} onClick={onPress}>{children}</button>;
}
export function FlatList<T>({ data, renderItem, keyExtractor, ListEmptyComponent }: {
  data: T[]; renderItem: (row: { item: T; index: number }) => ReactNode;
  keyExtractor: (item: T) => string; ListEmptyComponent?: ReactNode;
}) {
  return data.length ? data.map((item, index) =>
    <Fragment key={keyExtractor(item)}>{renderItem({ item, index })}</Fragment>) : ListEmptyComponent;
}
