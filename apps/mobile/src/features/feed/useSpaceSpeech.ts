import { useLayoutEffect, useState } from "react";
import { AppState } from "react-native";
import type { FeedSpace } from "@infinite/attention/feed";
import { SpaceSpeechPlayback, type SpeechState } from "./spaceSpeechPlayback";

export function useSpaceSpeech(space: FeedSpace | null, listening: boolean): SpeechState {
  const [state, setState] = useState<SpeechState>({ speaking: null, error: null, stopping: false });
  const [playback] = useState(() => new SpaceSpeechPlayback(() => import("expo-speech"), setState));

  useLayoutEffect(() => {
    const subscription = AppState.addEventListener("change", (next) => {
      if (next !== "active") playback.suspend();
    });
    return () => {
      playback.suspend();
      subscription.remove();
    };
  }, [playback]);

  useLayoutEffect(() => {
    playback.update(space, listening && AppState.currentState === "active");
  }, [playback, space, listening]);

  return state;
}
