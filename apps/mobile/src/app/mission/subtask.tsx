import { Text } from "react-native";
import { useLocalSearchParams } from "expo-router";
import { ConnectedScreen } from "../../components/ConnectedScreen";
import { MissionSubtaskInspector } from "../../features/board/MissionSubtaskInspector";

export default function MissionSubtaskRoute() {
  const { id, subtask, machine } = useLocalSearchParams<{ id?: string; subtask?: string; machine?: string }>();
  return <ConnectedScreen key={machine} missing="Pair a machine to see this subtask."
    render={connection => id && subtask
      ? <MissionSubtaskInspector key={`${id}/${subtask}`} connection={connection} missionId={id} subtaskId={subtask} />
      : <Text accessibilityRole="alert">This subtask link is incomplete.</Text>} />;
}
