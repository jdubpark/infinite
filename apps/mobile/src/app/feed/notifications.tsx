import { FeedGate } from "../../features/feed/FeedGate";
import { FeedNotificationsScreen } from "../../features/feed/FeedNotificationsScreen";

export default function FeedNotificationsRoute() {
  return (
    <FeedGate
      render={({ connection, machine }) => (
        <FeedNotificationsScreen key={machine ?? "default"} connection={connection} />
      )}
    />
  );
}
