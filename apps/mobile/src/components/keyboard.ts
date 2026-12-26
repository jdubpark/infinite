import { useEffect, useState } from "react";
import { Keyboard, type LayoutChangeEvent } from "react-native";
import { theme } from "../theme";

export function useKeyboardPadding(): number {
  const [height, setHeight] = useState(0);
  useEffect(() => {
    const shown = Keyboard.addListener("keyboardDidShow", (event) => setHeight(event.endCoordinates.height));
    const hidden = Keyboard.addListener("keyboardDidHide", () => setHeight(0));
    return () => { shown.remove(); hidden.remove(); };
  }, []);
  return height;
}

export function useDockLayout() {
  const [height, setHeight] = useState<number>(theme.breakpoint.medium);
  const onLayout = (event: LayoutChangeEvent) => setHeight(event.nativeEvent.layout.height);
  const [header, setHeader] = useState<number>(theme.size.bar);
  const onHeaderLayout = (event: LayoutChangeEvent) => setHeader(event.nativeEvent.layout.height);
  const available = height - header;
  const short = available < theme.size.target + 2 * theme.size.bar;
  const record = { flex: 1, minHeight: Math.max(0, Math.min(theme.size.target, available - theme.size.bar)) };
  const dock = { flexGrow: 0, flexShrink: 1, minHeight: Math.max(0, Math.min(available, theme.size.bar)) };
  return { dock, compact: height < theme.breakpoint.medium, short, record, onLayout, onHeaderLayout };
}
