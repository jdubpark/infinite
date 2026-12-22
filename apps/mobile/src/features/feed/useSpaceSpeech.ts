import { useLayoutEffect, useState } from "react";
import { AppState } from "react-native";
import type { FeedSpace } from "@infinite/attention/feed";
import { SpaceSpeechPlayback, type SpeechState } from "./spaceSpeechPlayback";

export function useSpaceSpeech(space: FeedSpace | null, listening: boolean): SpeechState {
  const [state, setState] = useState<SpeechState>({ speaking: null, error: null, stopping: false });
  const [playback] = useState(() => new SpaceSpeechPlayback(() => import("expo-speech"), setState));
  const [foreground, setForeground] = useState(() => AppState.currentState === "active");

  useLayoutEffect(() => {
    const subscription = AppState.addEventListener("change", (next) => {
      if (next !== "active") playback.suspend();
      setForeground(next === "active");
    });
    setForeground(AppState.currentState === "active");
    return () => {
      playback.suspend();
      subscription.remove();
    };
  }, [playback]);

  useLayoutEffect(() => {
    playback.update(space, listening && foreground && AppState.currentState === "active");
  }, [playback, space, listening, foreground]);

  return state;
}
