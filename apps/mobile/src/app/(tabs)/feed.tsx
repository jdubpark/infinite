import { theme } from "../../theme";
import { ActivityIndicator, StyleSheet } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useIsFocused } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { MachineAccess } from "../../components/MachineAccess";
import { FeedHomeScreen } from "../../features/feed/FeedHomeScreen";
import { feedStyles, useFeedTheme } from "../../features/feed/theme";
import { useSharedMachine } from "../../store/machines";

export default function FeedTab() {
  const feedTheme = useFeedTheme();
  const s = styles(feedTheme);
  const { loaded, active, connection } = useSharedMachine();
  const focused = useIsFocused();
  if (!loaded || !connection) {
    return (
      <SafeAreaView edges={["top", "left", "right"]} style={s.safe}>
        {focused ? <StatusBar style={feedTheme.scheme === "dark" ? "light" : "dark"} /> : null}
        <ActivityIndicator style={s.loading} color={feedTheme.colors.blue} />
      </SafeAreaView>
    );
  }
  return (
    <SafeAreaView edges={["top", "left", "right"]} style={s.safe}>
      {focused ? <StatusBar style={feedTheme.scheme === "dark" ? "light" : "dark"} /> : null}
      <MachineAccess key={active} tab connection={connection}><FeedHomeScreen connection={connection} /></MachineAccess>
    </SafeAreaView>
  );
}

const styles = feedStyles((feedTheme) => StyleSheet.create({
  safe: { flex: 1, backgroundColor: feedTheme.colors.canvas },
  loading: { marginTop: theme.space.open },
}));
