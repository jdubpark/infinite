import { useSyncExternalStore } from "react";
import { StyleSheet, useColorScheme } from "react-native";
import * as SecureStore from "expo-secure-store";
import { createFeedAppearance } from "./appearance";
import { feedColors, type FeedColors, type FeedScheme } from "./look";

export type { FeedColors, FeedScheme } from "./look";

const shared = {
  hairline: StyleSheet.hairlineWidth,
  radius: {
    card: 12,
    sheet: 20,
    pill: 999,
  },
  type: {
    title: { fontSize: 20, lineHeight: 24, fontWeight: "700" as const, letterSpacing: -0.3 },
    focalBody: { fontSize: 17, lineHeight: 24, fontWeight: "400" as const },
    body: { fontSize: 15, lineHeight: 21, fontWeight: "400" as const },
    name: { fontSize: 15, lineHeight: 20, fontWeight: "700" as const },
    meta: { fontSize: 14, lineHeight: 19, fontWeight: "400" as const },
    small: { fontSize: 13, lineHeight: 18, fontWeight: "400" as const },
    chip: { fontSize: 12, lineHeight: 16, fontWeight: "600" as const },
  },
  tabBarHeight: 58,
  gutterWidth: 48,
  avatarSize: 40,
} as const;

export type FeedTheme = typeof shared & { readonly scheme: FeedScheme; readonly colors: FeedColors };

export const feedThemes: Record<FeedScheme, FeedTheme> = {
  light: { ...shared, scheme: "light", colors: feedColors.light },
  dark: { ...shared, scheme: "dark", colors: feedColors.dark },
};

const preference = createFeedAppearance(SecureStore);

export const setFeedAppearance = preference.select;

export function useFeedAppearance() {
  return useSyncExternalStore(preference.subscribe, preference.snapshot, preference.snapshot);
}

export function useFeedTheme(): FeedTheme {
  const { choice } = useFeedAppearance();
  const app = useColorScheme();
  return feedThemes[choice === "auto" ? (app === "dark" ? "dark" : "light") : choice];
}

export function feedStyles<Styles>(build: (theme: FeedTheme) => Styles): (theme: FeedTheme) => Styles {
  const sheets = new Map<FeedScheme, Styles>();
  return (theme) => {
    let sheet = sheets.get(theme.scheme);
    if (!sheet) {
      sheet = build(theme);
      sheets.set(theme.scheme, sheet);
    }
    return sheet;
  };
}
