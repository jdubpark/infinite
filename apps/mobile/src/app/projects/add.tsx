import { ConnectedScreen } from "../../components/ConnectedScreen";
import { AddProject } from "../../features/projects/AddProject";

export default function AddProjectRoute() {
  return <ConnectedScreen missing="Pair a machine to add a project." render={connection => <AddProject connection={connection} />} />;
}
