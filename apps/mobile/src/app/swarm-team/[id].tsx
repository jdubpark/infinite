import { SessionGate } from "../../features/session/SessionGate";
import { TeamBoardScreen } from "../../features/swarm/TeamBoardScreen";

export default function TeamBoardRoute() {
  return <SessionGate render={(connection, id) => <TeamBoardScreen connection={connection} id={id} />} />;
}
