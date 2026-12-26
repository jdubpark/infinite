import { theme } from "../../../theme";
import { StyleSheet, Text, View } from "react-native";
import { FeedGate } from "../../../features/feed/FeedGate";
import { FeedThreadScreen } from "../../../features/feed/FeedThreadScreen";
import { feedStyles, useFeedTheme } from "../../../features/feed/theme";

export default function FeedPostRoute() {
  const s = styles(useFeedTheme());
  return (
    <FeedGate
      render={({ connection, id, machine }) =>
        id ? (
          <FeedThreadScreen key={`${machine ?? ""}/${id}`} connection={connection} postId={id} />
        ) : (
          <View style={s.center}>
            <Text style={s.text}>Missing post id.</Text>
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
