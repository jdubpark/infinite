import * as nodeModule from "node:module";

export function loadPhone() {
  if (typeof nodeModule.registerHooks !== "function") return undefined;
  const native = new URL("./mobile-native.ts", import.meta.url).href;
  const hooks = new URL("./react-hooks.ts", import.meta.url).href;
  const stubs: Record<string, string> = {
    "react-native": native,
    "react-native-safe-area-context": native,
    "react-native-svg": native,
    "expo-crypto": native,
    "expo-notifications": native,
    "expo-secure-store": native,
    react: hooks,
    "expo-router": hooks,
  };
  nodeModule.registerHooks({
    resolve: (specifier, context, next) => {
      if (Object.hasOwn(stubs, specifier)) return { url: stubs[specifier], shortCircuit: true };
      if (specifier === "./client" && context.parentURL?.endsWith("/apps/mobile/src/api/useLive.ts"))
        return { url: native, shortCircuit: true };
      return next(specifier, context);
    },
  });
  const require = nodeModule.createRequire(import.meta.url);
  const client = require("../../apps/mobile/src/api/client.ts") as typeof import("../../apps/mobile/src/api/client.ts");
  return {
    ...client,
    ...(require("../../apps/mobile/src/features/feed/useFeed.ts") as typeof import("../../apps/mobile/src/features/feed/useFeed.ts")),
    openRemoteEvents: client.openEvents,
    ...(require("../../apps/mobile/src/api/useLive.ts") as typeof import("../../apps/mobile/src/api/useLive.ts")),
    ...(require("../../apps/mobile/src/api/witness.ts") as typeof import("../../apps/mobile/src/api/witness.ts")),
    ...(require("../../apps/mobile/src/api/usePoll.ts") as typeof import("../../apps/mobile/src/api/usePoll.ts")),
    ...(require("../../apps/mobile/src/features/session/useSessionControl.ts") as typeof import("../../apps/mobile/src/features/session/useSessionControl.ts")),
    ...(require("./mobile-native.ts") as typeof import("./mobile-native.ts")),
    ...(require("./react-hooks.ts") as typeof import("./react-hooks.ts")),
  };
}
