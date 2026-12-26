import { Tabs } from "expo-router";
import { Text, useWindowDimensions, type ColorValue } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Glyph } from "../../components/Icon";
import { FeedTabIcon } from "../../features/feed/icons";
import { useFeedTheme } from "../../features/feed/theme";
import { SwarmIcon } from "../../features/swarm/SwarmIcon";
import { readingWidth, tabMetrics, theme } from "../../theme";

function iconColor(color: ColorValue) {
  return typeof color === "string" ? color : theme.colors.mutedInk;
}

export default function TabsLayout() {
  const insets = useSafeAreaInsets();
  const { width, fontScale } = useWindowDimensions();
  const feedTheme = useFeedTheme();
  const tabs = tabMetrics(readingWidth(width) - insets.left - insets.right, fontScale);
  const barHeight = Math.round(theme.size.bar + (tabs.scale - 1) * theme.type.caption.lineHeight) + insets.bottom;
  const bar = { height: barHeight, paddingBottom: insets.bottom, paddingTop: theme.space.tight };
  return <Tabs screenOptions={{
    headerShown: false,
    tabBarHideOnKeyboard: true,
    tabBarActiveTintColor: theme.colors.forest,
    tabBarInactiveTintColor: theme.colors.mutedInk,
    tabBarStyle: { ...bar, backgroundColor: theme.colors.paper, borderTopColor: theme.colors.rule },
    tabBarLabelPosition: "below-icon",
    tabBarLabel: ({ children, color, focused }) => (
      <Text numberOfLines={1} maxFontSizeMultiplier={tabs.scale} style={{ color, ...theme.type.caption, fontWeight: focused ? "700" : "500", marginBottom: theme.space.tight }}>
        {children}
      </Text>
    ),
  }}>
    <Tabs.Screen name="index" options={{
      title: "Board",
      tabBarAccessibilityLabel: "Board",
      tabBarIcon: ({ color, focused }) => <Glyph name="board" size={theme.icon.tab} color={iconColor(color)} selected={focused} />,
    }} />
    <Tabs.Screen name="sessions" options={{
      title: "Sessions",
      tabBarItemStyle: { minWidth: tabs.sessions },
      tabBarAccessibilityLabel: "Sessions inbox",
      tabBarIcon: ({ color, focused }) => <Glyph name="terminal" size={theme.icon.tab} color={iconColor(color)} selected={focused} />,
    }} />
    <Tabs.Screen name="swarm" options={{
      title: "Swarm",
      tabBarAccessibilityLabel: "Swarm of agents",
      tabBarIcon: ({ color, focused }) => <SwarmIcon name="swarm" size={theme.icon.tab} color={iconColor(color)} selected={focused} />,
    }} />
    <Tabs.Screen name="feed" options={{
      title: "Feed",
      tabBarAccessibilityLabel: "Feed",
      tabBarActiveTintColor: feedTheme.colors.ink,
      tabBarInactiveTintColor: feedTheme.colors.secondary,
      tabBarStyle: { ...bar, backgroundColor: feedTheme.colors.canvas, borderTopColor: feedTheme.colors.hairline },
      tabBarIcon: ({ focused, color }) => <FeedTabIcon size={theme.icon.tab} filled={focused} color={iconColor(color)} />,
    }} />
    <Tabs.Screen name="understanding" options={{
      title: "Understand",
      tabBarItemStyle: { minWidth: tabs.understand },
      tabBarAccessibilityLabel: "Understand workspaces",
      tabBarIcon: ({ color, focused }) => <Glyph name="book" size={theme.icon.tab} color={iconColor(color)} selected={focused} />,
    }} />
  </Tabs>;
}
