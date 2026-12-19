import { FeedGate } from "../../features/feed/FeedGate";
import { FeedSearchScreen } from "../../features/feed/FeedSearchScreen";

export default function FeedSearchRoute() {
  return (
    <FeedGate
      render={({ connection, machine, query }) => (
        <FeedSearchScreen key={`${machine ?? "default"}:${query ?? ""}`} connection={connection} initialQuery={query ?? ""} />
      )}
    />
  );
}
