import { KeyboardAvoidingView, View } from "react-native";
import { Stack, useSegments } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider } from "react-native-safe-area-context";
import "../features/understanding/WorkspaceAccess";
import { AuditAlarmBanner } from "../components/AuditAlarmBanner";
import { useFeedTheme } from "../features/feed/theme";
import { theme } from "../theme";
import {
  installNotificationHandler,
  useNotificationRouting,
} from "../push/handler";

installNotificationHandler();

export default function Layout() {
  useNotificationRouting();
  const segments = useSegments();
  const feedTheme = useFeedTheme();
  const inFeed = segments.some(segment => segment === "feed");
  return (
    <SafeAreaProvider style={{ backgroundColor: inFeed ? feedTheme.colors.canvas : theme.colors.canvas }}>
      <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding">
        <View style={{ flex: 1, ...theme.frame.reading }}>
          <StatusBar style={inFeed && feedTheme.scheme === "dark" ? "light" : "dark"} />
          <AuditAlarmBanner />
          <Stack
            screenOptions={{
              headerShown: false,
              contentStyle: { backgroundColor: inFeed ? feedTheme.colors.canvas : theme.colors.paper },
            }}
          >
            <Stack.Screen name="index" />
            <Stack.Screen name="pair" />
            <Stack.Screen name="(tabs)" />
            <Stack.Screen name="mission/[id]" />
          </Stack>
        </View>
      </KeyboardAvoidingView>
    </SafeAreaProvider>
  );
}
