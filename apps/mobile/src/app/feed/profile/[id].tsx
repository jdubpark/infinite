import { StyleSheet, Text, View } from "react-native";
import { FeedGate } from "../../../features/feed/FeedGate";
import { FeedProfileScreen } from "../../../features/feed/FeedProfileScreen";
import { feedTheme } from "../../../features/feed/theme";

export default function FeedProfileRoute() {
  return (
    <FeedGate
      render={({ connection, id, machine }) =>
        id ? (
          <FeedProfileScreen key={`${machine ?? ""}/${id}`} connection={connection} profileId={id} />
        ) : (
          <View style={s.center}>
            <Text style={s.text}>Missing profile id.</Text>
          </View>
        )
      }
    />
  );
}

const s = StyleSheet.create({
  center: { flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: feedTheme.colors.canvas },
  text: { fontSize: 15, color: feedTheme.colors.secondary },
});
