import { ActivityIndicator, StyleSheet } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useIsFocused } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { FeedHomeScreen } from "../../features/feed/FeedHomeScreen";
import { feedTheme } from "../../features/feed/theme";
import { useSharedMachine } from "../../store/machines";

export default function FeedTab() {
  const { loaded, active, connection } = useSharedMachine();
  const focused = useIsFocused();
  if (!loaded || !connection) {
    return (
      <SafeAreaView edges={["top", "left", "right"]} style={s.safe}>
        {focused ? <StatusBar style="light" /> : null}
        <ActivityIndicator style={s.loading} color={feedTheme.colors.blue} />
      </SafeAreaView>
    );
  }
  return (
    <SafeAreaView edges={["top", "left", "right"]} style={s.safe}>
      {focused ? <StatusBar style="light" /> : null}
      <FeedHomeScreen key={active} connection={connection} />
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  safe: { flex: 1, backgroundColor: feedTheme.colors.canvas },
  loading: { marginTop: 100 },
});
