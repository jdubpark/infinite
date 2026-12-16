import { createContext, createElement, useEffect, useState, type ReactNode } from "react";
import { AccessibilityInfo } from "react-native";

export const FRAME_MS = 400;
const FRAME_CYCLE = 240;

export const Frame = createContext(0);

export function useReduceMotion(): boolean | undefined {
  const [reduced, setReduced] = useState<boolean>();
  useEffect(() => {
    let live = true;
    AccessibilityInfo.isReduceMotionEnabled().then(value => { if (live) setReduced(value); }, () => { if (live) setReduced(true); });
    const subscription = AccessibilityInfo.addEventListener("reduceMotionChanged", value => setReduced(value));
    return () => { live = false; subscription.remove(); };
  }, []);
  return reduced;
}

export function FrameClock({ active, children }: { active: boolean; children: ReactNode }) {
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setFrame(value => (value + 1) % FRAME_CYCLE), FRAME_MS);
    return () => clearInterval(timer);
  }, [active]);
  return createElement(Frame.Provider, { value: active ? frame : 0 }, children);
}
