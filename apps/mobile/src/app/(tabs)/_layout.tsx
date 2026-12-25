import { Tabs } from "expo-router";
import { Text, type ColorValue } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Glyph } from "../../components/Icon";
import { FeedTabIcon } from "../../features/feed/icons";
import { useFeedTheme } from "../../features/feed/theme";
import { SwarmIcon } from "../../features/swarm/SwarmIcon";
import { theme } from "../../theme";

function iconColor(color: ColorValue) {
  return typeof color === "string" ? color : theme.colors.mutedInk;
}

export default function TabsLayout() {
  const insets = useSafeAreaInsets();
  const feedTheme = useFeedTheme();
  const bar = { height: feedTheme.tabBarHeight + insets.bottom, paddingBottom: insets.bottom, paddingTop: 4 };
  return <Tabs screenOptions={{
    headerShown: false,
    tabBarActiveTintColor: theme.colors.forest,
    tabBarInactiveTintColor: theme.colors.mutedInk,
    tabBarStyle: { ...bar, backgroundColor: theme.colors.paper, borderTopColor: theme.colors.rule },
    tabBarLabelPosition: "below-icon",
    tabBarLabel: ({ children, color, focused }) => (
      <Text numberOfLines={1} adjustsFontSizeToFit style={{ color, fontSize: 12, fontWeight: focused ? "700" : "500", marginBottom: 5 }}>
        {children}
      </Text>
    ),
  }}>
    <Tabs.Screen name="index" options={{
      title: "Board",
      tabBarAccessibilityLabel: "Board",
      tabBarIcon: ({ color, focused }) => <Glyph name="board" size={23} color={iconColor(color)} selected={focused} />,
    }} />
    <Tabs.Screen name="sessions" options={{
      title: "Sessions",
      tabBarAccessibilityLabel: "Sessions inbox",
      tabBarIcon: ({ color, focused }) => <Glyph name="terminal" size={23} color={iconColor(color)} selected={focused} />,
    }} />
    <Tabs.Screen name="swarm" options={{
      title: "Swarm",
      tabBarAccessibilityLabel: "Swarm of agents",
      tabBarIcon: ({ color, focused }) => <SwarmIcon name="swarm" size={23} color={iconColor(color)} selected={focused} />,
    }} />
    <Tabs.Screen name="feed" options={{
      title: "Feed",
      tabBarAccessibilityLabel: "Feed",
      tabBarActiveTintColor: feedTheme.colors.ink,
      tabBarInactiveTintColor: feedTheme.colors.secondary,
      tabBarStyle: { ...bar, backgroundColor: feedTheme.colors.canvas, borderTopColor: feedTheme.colors.hairline },
      tabBarIcon: ({ focused, color }) => <FeedTabIcon size={23} filled={focused} color={iconColor(color)} />,
    }} />
    <Tabs.Screen name="understanding" options={{
      title: "Understand",
      tabBarAccessibilityLabel: "Understand workspaces",
      tabBarIcon: ({ color, focused }) => <Glyph name="book" size={23} color={iconColor(color)} selected={focused} />,
    }} />
  </Tabs>;
}
