import { Tabs } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Glyph } from "../../components/Icon";
import { FeedTabIcon } from "../../features/feed/icons";
import { useFeedTheme } from "../../features/feed/theme";
import { MonkeyGlyph } from "../../features/swarm/Monkey";
import { theme } from "../../theme";

const TAB_BAR_HEIGHT = 58;

export default function TabsLayout() {
  const insets = useSafeAreaInsets();
  const feedTheme = useFeedTheme();
  return <Tabs screenOptions={{
    headerShown: false,
    tabBarActiveTintColor: theme.colors.forest,
    tabBarInactiveTintColor: theme.colors.mutedInk,
    tabBarStyle: { backgroundColor: theme.colors.paper, borderTopColor: theme.colors.rule, height: TAB_BAR_HEIGHT + insets.bottom, paddingBottom: insets.bottom },
    tabBarLabelStyle: { fontSize: 12, fontWeight: "600" },
  }}>
    <Tabs.Screen name="index" options={{ title: "Board", tabBarAccessibilityLabel: "Board", tabBarIcon: ({ focused }) => <Glyph name="stack" size={20} color={focused ? theme.colors.forest : theme.colors.mutedInk} /> }} />
    <Tabs.Screen name="sessions" options={{ title: "Sessions", tabBarAccessibilityLabel: "Sessions inbox", tabBarIcon: ({ focused }) => <Glyph name="terminal" size={20} color={focused ? theme.colors.forest : theme.colors.mutedInk} /> }} />
    <Tabs.Screen name="swarm" options={{ title: "Swarm", tabBarAccessibilityLabel: "Swarm of agents", tabBarIcon: ({ focused }) => <MonkeyGlyph pixel={2} color={focused ? theme.colors.forest : theme.colors.mutedInk} /> }} />
    <Tabs.Screen
      name="feed"
      options={{
        title: "Feed",
        tabBarAccessibilityLabel: "Feed",
        tabBarActiveTintColor: feedTheme.colors.ink,
        tabBarInactiveTintColor: feedTheme.colors.secondary,
        tabBarStyle: {
          backgroundColor: feedTheme.colors.canvas,
          borderTopColor: feedTheme.colors.hairline,
          height: TAB_BAR_HEIGHT + insets.bottom,
          paddingBottom: insets.bottom,
        },
        tabBarIcon: ({ focused }) => (
          <FeedTabIcon
            size={21}
            filled={focused}
            color={focused ? feedTheme.colors.ink : feedTheme.colors.secondary}
          />
        ),
      }}
    />
    <Tabs.Screen name="understanding" options={{ title: "Understand", tabBarAccessibilityLabel: "Understand workspaces", tabBarIcon: ({ focused }) => <Glyph name="target" size={20} color={focused ? theme.colors.forest : theme.colors.mutedInk} /> }} />
  </Tabs>;
}
