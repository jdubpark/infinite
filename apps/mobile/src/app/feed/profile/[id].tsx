import { theme } from "../../../theme";
import { StyleSheet, Text, View } from "react-native";
import { FeedGate } from "../../../features/feed/FeedGate";
import { FeedProfileScreen } from "../../../features/feed/FeedProfileScreen";
import { feedStyles, useFeedTheme } from "../../../features/feed/theme";

export default function FeedProfileRoute() {
  const s = styles(useFeedTheme());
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

const styles = feedStyles((feedTheme) => StyleSheet.create({
  center: { flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: feedTheme.colors.canvas },
  text: { ...theme.type.compact, color: feedTheme.colors.secondary },
}));
