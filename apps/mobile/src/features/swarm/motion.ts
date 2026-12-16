import { createContext, useEffect, useState } from "react";
import { AccessibilityInfo, Animated, Easing } from "react-native";
import { WING_PERIOD_MS, wingBeat } from "./look";

export type WingScales = readonly [Animated.AnimatedInterpolation<number>, Animated.AnimatedInterpolation<number>];

export const WingBeat = createContext<WingScales | null>(null);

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

export function useWingBeat(active: boolean): WingScales | null {
  const [{ clock, scales }] = useState(() => {
    const value = new Animated.Value(0);
    const scales: WingScales = [value.interpolate(wingBeat(0)), value.interpolate(wingBeat(1))];
    return { clock: value, scales };
  });
  useEffect(() => {
    if (!active) return;
    const loop = Animated.loop(Animated.timing(clock, { toValue: 1, duration: WING_PERIOD_MS, easing: Easing.linear, useNativeDriver: true, isInteraction: false }));
    loop.start();
    return () => { loop.stop(); clock.setValue(0); };
  }, [active, clock]);
  return active ? scales : null;
}
