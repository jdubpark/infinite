import { ActivityIndicator, StyleSheet } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { MachineAccess } from "../../components/MachineAccess";
import { SwarmScreen } from "../../features/swarm/SwarmScreen";
import { useSharedMachine } from "../../store/machines";
import { theme } from "../../theme";

export default function SwarmTab() {
  const { loaded, active, connection } = useSharedMachine();
  if (!loaded || !connection) return <SafeAreaView style={s.safe}><ActivityIndicator style={s.loading} color={theme.colors.forest} /></SafeAreaView>;
  return <MachineAccess key={active} tab connection={connection}><SwarmScreen connection={connection} /></MachineAccess>;
}

const s = StyleSheet.create({ safe: { flex: 1, backgroundColor: theme.colors.paper }, loading: { marginTop: theme.space.open } });
