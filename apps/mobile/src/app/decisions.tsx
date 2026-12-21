import { useLocalSearchParams } from "expo-router";
import { ConnectedScreen } from "../components/ConnectedScreen";
import { DecisionQueueScreen } from "../features/queue/DecisionQueueScreen";

export default function DecisionsRoute() {
  const { decision } = useLocalSearchParams<{ decision?: string }>();
  return <ConnectedScreen missing="Pair a machine to answer its decisions."
    render={(connection, machine) => <DecisionQueueScreen key={JSON.stringify([machine, decision])} connection={connection} requested={decision} />} />;
}
