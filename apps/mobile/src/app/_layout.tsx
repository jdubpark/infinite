import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider } from "react-native-safe-area-context";
import "../features/understanding/WorkspaceAccess";
import { theme } from "../theme";
import {
  installNotificationHandler,
  useNotificationRouting,
} from "../push/handler";

installNotificationHandler();

export default function Layout() {
  useNotificationRouting();
  return (
    <SafeAreaProvider>
      <StatusBar style="dark" />
      <Stack
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: theme.colors.paper },
        }}
      >
        <Stack.Screen name="index" />
        <Stack.Screen name="pair" />
        <Stack.Screen name="(tabs)" />
        <Stack.Screen name="mission/[id]" />
      </Stack>
    </SafeAreaProvider>
  );
}
