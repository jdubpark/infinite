import { ActivityIndicator, StyleSheet } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { SwarmScreen } from "../../features/swarm/SwarmScreen";
import { useSharedMachine } from "../../store/machines";
import { theme } from "../../theme";

export default function SwarmTab() {
  const { loaded, active, connection } = useSharedMachine();
  if (!loaded || !connection) return <SafeAreaView style={s.safe}><ActivityIndicator style={s.loading} color={theme.colors.forest} /></SafeAreaView>;
  return <SwarmScreen key={active} connection={connection} />;
}

const s = StyleSheet.create({ safe: { flex: 1, backgroundColor: theme.colors.paper }, loading: { marginTop: 100 } });
