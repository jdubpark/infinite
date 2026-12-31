import test from "node:test";
import assert from "node:assert/strict";
import * as nodeModule from "node:module";

function loadPush() {
  if (typeof nodeModule.registerHooks !== "function") return undefined;
  const native = new URL("./fixtures/mobile-push-native.ts", import.meta.url).href;
  const stubs = new Set([
    "expo-notifications",
    "expo-device",
    "expo-constants",
    "expo-secure-store",
    "react-native",
  ]);
  nodeModule.registerHooks({
    resolve: (specifier, context, next) => {
      if (stubs.has(specifier)) return { url: native, shortCircuit: true };
      if (specifier === "../api/client" && context.parentURL?.endsWith("/apps/mobile/src/push/register.ts")) {
        return { url: native, shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  const require = nodeModule.createRequire(import.meta.url);
  const resolved = require.resolve("../apps/mobile/src/push/register.ts");
  delete require.cache[resolved];
  return {
    ...(require(resolved) as typeof import("../apps/mobile/src/push/register.ts")),
    ...(require("./fixtures/mobile-push-native.ts") as typeof import("./fixtures/mobile-push-native.ts")),
  };
}

const env = loadPush();
const skip = !env && "module.registerHooks requires Node 22.15+";
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const machineA = { id: "machine-a", url: "http://127.0.0.1:4101", token: "tok-a" };
const machineB = { id: "machine-b", url: "http://127.0.0.1:4102", token: "tok-b" };

function hostTracker() {
  const hostState = new Map<string, string>();
  const delivered: string[] = [];
  const apply = (key: string, method: string, token: string) => {
    delivered.push(`${method}:${key}:${token}`);
    if (method === "DELETE") {
      if (hostState.get(key) === token) hostState.delete(key);
    } else {
      hostState.set(key, token);
    }
  };
  return { hostState, delivered, apply };
}

test("a registration accepted more than seven days ago is posted again on the next return to the foreground", { skip }, async t => {
  const { PUSH_REFRESH_AFTER_MS, pushTestControl, registerForPush, setAppState, unregisterPush } = env!;
  pushTestControl.reset();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  try {
    assert.equal(await registerForPush(machineA), "registered");
    assert.equal(await registerForPush(machineB), "registered");
    pushTestControl.clearCalls();
    const posts = () => pushTestControl.calls().filter(call => call.method !== "DELETE").map(call => `${call.key}:${(call.body as { token: string }).token}`);

    t.mock.timers.tick(PUSH_REFRESH_AFTER_MS - 1);
    setAppState("background");
    setAppState("active");
    await flush();
    assert.deepEqual(posts(), []);

    t.mock.timers.tick(1);
    setAppState("background");
    setAppState("active");
    await flush();
    assert.deepEqual(posts(), ["machine-a:ExponentPushToken[initial]", "machine-b:ExponentPushToken[initial]"]);

    setAppState("background");
    setAppState("active");
    await flush();
    assert.equal(posts().length, 2, "a refreshed registration waits another seven days");
  } finally {
    await unregisterPush(machineA);
    await unregisterPush(machineB);
    t.mock.timers.reset();
    pushTestControl.reset();
  }
});

test("rotation waiting behind refreshes never re-registers an unregistered profile and orders DELETE after POST", { skip }, async t => {
  const { PUSH_REFRESH_AFTER_MS, pushTestControl, registerForPush, setAppState, unregisterPush } = env!;
  pushTestControl.reset();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const { hostState, apply } = hostTracker();
  try {
    pushTestControl.setApiHandler(async (connection, _path, init) => {
      apply(connection.id ?? connection.url, init?.method ?? "POST", (init?.body as { token: string }).token);
      return {};
    });
    assert.equal(await registerForPush(machineA), "registered");
    assert.equal(await registerForPush(machineB), "registered");

    const releaseRefresh = new Map<string, () => void>();
    pushTestControl.setTokenFetcher(async () => ({ data: "ExponentPushToken[rot-after-refresh]" }));
    pushTestControl.setApiHandler(async (connection, _path, init) => {
      const key = connection.id ?? connection.url;
      const method = init?.method ?? "POST";
      const token = (init?.body as { token: string }).token;
      if (method !== "DELETE" && token === "ExponentPushToken[initial]") {
        await new Promise<void>(resolve => {
          releaseRefresh.set(key, resolve);
        });
      }
      apply(key, method, token);
      return {};
    });

    t.mock.timers.tick(PUSH_REFRESH_AFTER_MS);
    setAppState("background");
    setAppState("active");
    await flush();
    assert.equal(typeof releaseRefresh.get("machine-a"), "function");
    assert.equal(typeof releaseRefresh.get("machine-b"), "function");

    pushTestControl.clearCalls();
    pushTestControl.emitTokenRotation({ type: "android", data: "fcm-interleaved" });
    await flush();

    const unregA = unregisterPush(machineA);
    await flush();
    releaseRefresh.get("machine-a")!();
    await unregA;
    releaseRefresh.get("machine-b")!();
    await flush();

    assert.equal(hostState.get("machine-a"), undefined);
    assert.equal(hostState.get("machine-b"), "ExponentPushToken[rot-after-refresh]");
    assert.deepEqual(pushTestControl.calls().filter(call => call.key === "machine-a" && call.method === "POST"), []);

    let releaseSecondRotation!: () => void;
    pushTestControl.setTokenFetcher(async () => ({ data: "ExponentPushToken[rot-in-flight-unreg]" }));
    pushTestControl.setApiHandler(async (connection, _path, init) => {
      const key = connection.id ?? connection.url;
      const method = init?.method ?? "POST";
      const token = (init?.body as { token: string }).token;
      if (method !== "DELETE" && token === "ExponentPushToken[rot-in-flight-unreg]") {
        await new Promise<void>(resolve => {
          releaseSecondRotation = resolve;
        });
      }
      apply(key, method, token);
      return {};
    });
    pushTestControl.emitTokenRotation({ type: "android", data: "fcm-in-flight-unreg" });
    await flush();
    assert.equal(typeof releaseSecondRotation, "function");
    const unregB = unregisterPush(machineB);
    await flush();
    releaseSecondRotation();
    await unregB;
    await flush();
    assert.equal(hostState.get("machine-b"), undefined);
  } finally {
    await unregisterPush(machineA);
    await unregisterPush(machineB);
    t.mock.timers.reset();
    pushTestControl.reset();
  }
});

test("an in-flight foreground refresh never overwrites a newer registration or rotation on the host", { skip }, async t => {
  const { PUSH_REFRESH_AFTER_MS, pushTestControl, registerForPush, setAppState, unregisterPush } = env!;
  pushTestControl.reset();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const { hostState, delivered, apply } = hostTracker();
  try {
    pushTestControl.setApiHandler(async (connection, _path, init) => {
      apply(connection.id ?? connection.url, init?.method ?? "POST", (init?.body as { token: string }).token);
      return {};
    });
    assert.equal(await registerForPush(machineA), "registered");
    delivered.length = 0;

    let releaseRefresh!: () => void;
    pushTestControl.setTokenFetcher(async () => ({ data: "ExponentPushToken[newer-reg]" }));
    pushTestControl.setApiHandler(async (connection, _path, init) => {
      const key = connection.id ?? connection.url;
      const method = init?.method ?? "POST";
      const token = (init?.body as { token: string }).token;
      if (method === "POST" && token === "ExponentPushToken[initial]") {
        await new Promise<void>(resolve => {
          releaseRefresh = resolve;
        });
      }
      apply(key, method, token);
      return {};
    });

    t.mock.timers.tick(PUSH_REFRESH_AFTER_MS);
    setAppState("background");
    setAppState("active");
    await flush();
    assert.equal(typeof releaseRefresh, "function");

    const newerReg = registerForPush(machineA);
    await flush();
    assert.deepEqual(delivered, []);

    releaseRefresh();
    assert.equal(await newerReg, "registered");
    await flush();

    assert.equal(hostState.get("machine-a"), "ExponentPushToken[newer-reg]");
    assert.deepEqual(delivered, [
      "POST:machine-a:ExponentPushToken[initial]",
      "POST:machine-a:ExponentPushToken[newer-reg]",
    ]);

    delivered.length = 0;
    t.mock.timers.tick(PUSH_REFRESH_AFTER_MS);
    let releaseSecondReg!: () => void;
    pushTestControl.setTokenFetcher(async () => ({ data: "ExponentPushToken[newest-reg]" }));
    pushTestControl.setApiHandler(async (connection, _path, init) => {
      const key = connection.id ?? connection.url;
      const method = init?.method ?? "POST";
      const token = (init?.body as { token: string }).token;
      if (method === "POST" && token === "ExponentPushToken[newest-reg]") {
        await new Promise<void>(resolve => {
          releaseSecondReg = resolve;
        });
      }
      apply(key, method, token);
      return {};
    });

    const newestReg = registerForPush(machineA);
    await flush();
    assert.equal(typeof releaseSecondReg, "function");
    setAppState("background");
    setAppState("active");
    await flush();
    assert.deepEqual(delivered, []);

    releaseSecondReg();
    assert.equal(await newestReg, "registered");
    await flush();
    assert.equal(hostState.get("machine-a"), "ExponentPushToken[newest-reg]");
    assert.deepEqual(delivered, ["POST:machine-a:ExponentPushToken[newest-reg]"]);
  } finally {
    await unregisterPush(machineA);
    t.mock.timers.reset();
    pushTestControl.reset();
  }
});

test("unregisterPush waits for an in-flight registration POST and deletes even when the POST loses its response", { skip }, async () => {
  const { getPushStates, pushTestControl, registerForPush, unregisterPush } = env!;
  pushTestControl.reset();
  const { hostState, delivered, apply } = hostTracker();
  try {
    let settlePost!: () => void;
    pushTestControl.setTokenFetcher(async () => ({ data: "ExponentPushToken[in-flight-ok]" }));
    pushTestControl.setApiHandler(async (connection, _path, init) => {
      const key = connection.id ?? connection.url;
      const method = init?.method ?? "POST";
      const token = (init?.body as { token: string }).token;
      if (method === "POST" && token === "ExponentPushToken[in-flight-ok]") {
        await new Promise<void>(resolve => {
          settlePost = resolve;
        });
      }
      apply(key, method, token);
      return {};
    });

    const pendingReg = registerForPush(machineA);
    await flush();
    assert.equal(typeof settlePost, "function");

    const pendingUnreg = unregisterPush(machineA);
    await flush();
    assert.deepEqual(delivered, []);

    settlePost();
    await Promise.all([pendingReg, pendingUnreg]);
    await flush();
    assert.equal(hostState.get("machine-a"), undefined);
    assert.equal(getPushStates()["machine-a"], undefined);
    assert.deepEqual(delivered, [
      "POST:machine-a:ExponentPushToken[in-flight-ok]",
      "DELETE:machine-a:ExponentPushToken[in-flight-ok]",
    ]);

    delivered.length = 0;
    let rejectLostPost!: (error: Error) => void;
    pushTestControl.setTokenFetcher(async () => ({ data: "ExponentPushToken[lost-response]" }));
    pushTestControl.setApiHandler(async (connection, _path, init) => {
      const key = connection.id ?? connection.url;
      const method = init?.method ?? "POST";
      const token = (init?.body as { token: string }).token;
      if (method === "POST" && token === "ExponentPushToken[lost-response]") {
        apply(key, method, token);
        await new Promise<void>((_resolve, reject) => {
          rejectLostPost = reject;
        });
      }
      apply(key, method, token);
      return {};
    });

    const lostReg = registerForPush(machineA);
    await flush();
    assert.equal(typeof rejectLostPost, "function");
    assert.equal(hostState.get("machine-a"), "ExponentPushToken[lost-response]");

    const unregLost = unregisterPush(machineA);
    await flush();
    assert.deepEqual(delivered, ["POST:machine-a:ExponentPushToken[lost-response]"]);

    rejectLostPost(new Error("connection reset after host write"));
    await Promise.all([lostReg, unregLost]);
    await flush();
    assert.equal(hostState.get("machine-a"), undefined);
    assert.equal(getPushStates()["machine-a"], undefined);
    assert.deepEqual(delivered, [
      "POST:machine-a:ExponentPushToken[lost-response]",
      "DELETE:machine-a:ExponentPushToken[lost-response]",
    ]);
  } finally {
    await unregisterPush(machineA);
    pushTestControl.reset();
  }
});

test("stale registerForPush never overwrites an already-rotated profile while rotation waits on another profile", { skip }, async t => {
  const { getPushStates, pushTestControl, registerForPush, unregisterPush } = env!;
  pushTestControl.reset();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { hostState, delivered, apply } = hostTracker();
  try {
    pushTestControl.setApiHandler(async (connection, _path, init) => {
      apply(connection.id ?? connection.url, init?.method ?? "POST", (init?.body as { token: string }).token);
      return {};
    });
    assert.equal(await registerForPush(machineA), "registered");
    assert.equal(await registerForPush(machineB), "registered");
    delivered.length = 0;

    let releaseStaleFetch!: (value: { data: string }) => void;
    let releaseMachineBPost!: () => void;
    pushTestControl.setTokenFetcher(async options => {
      if (options?.devicePushToken) return { data: "ExponentPushToken[rot-v2]" };
      return await new Promise<{ data: string }>(resolve => {
        releaseStaleFetch = resolve;
      });
    });
    pushTestControl.setApiHandler(async (connection, _path, init) => {
      const key = connection.id ?? connection.url;
      const method = init?.method ?? "POST";
      const token = (init?.body as { token: string }).token;
      if (method === "POST" && key === "machine-b" && token === "ExponentPushToken[rot-v2]") {
        await new Promise<void>(resolve => {
          releaseMachineBPost = resolve;
        });
      }
      apply(key, method, token);
      return {};
    });

    const staleRegA = registerForPush(machineA);
    await flush();
    assert.equal(typeof releaseStaleFetch, "function");

    pushTestControl.emitTokenRotation({ type: "android", data: "fcm-v2" });
    await flush();
    assert.equal(typeof releaseMachineBPost, "function");
    assert.equal(hostState.get("machine-a"), "ExponentPushToken[rot-v2]");

    releaseStaleFetch({ data: "ExponentPushToken[stale-v1]" });
    assert.equal(await staleRegA, "registered");
    await flush();
    assert.equal(hostState.get("machine-a"), "ExponentPushToken[rot-v2]");
    assert.deepEqual(delivered, ["POST:machine-a:ExponentPushToken[rot-v2]"]);

    releaseMachineBPost();
    await flush();
    assert.equal(hostState.get("machine-a"), "ExponentPushToken[rot-v2]");
    assert.equal(hostState.get("machine-b"), "ExponentPushToken[rot-v2]");
    assert.equal(pushTestControl.storedToken(), "ExponentPushToken[rot-v2]");
    assert.equal(getPushStates()["machine-a"], "registered");
    assert.equal(getPushStates()["machine-b"], "registered");

    delivered.length = 0;
    let releaseInFlightRegPost!: () => void;
    pushTestControl.setTokenFetcher(async options => ({
      data: options?.devicePushToken ? "ExponentPushToken[rot-v3]" : "ExponentPushToken[reg-before-v3]",
    }));
    pushTestControl.setApiHandler(async (connection, _path, init) => {
      const key = connection.id ?? connection.url;
      const method = init?.method ?? "POST";
      const token = (init?.body as { token: string }).token;
      if (method === "POST" && token === "ExponentPushToken[reg-before-v3]") {
        await new Promise<void>(resolve => {
          releaseInFlightRegPost = resolve;
        });
      }
      apply(key, method, token);
      return {};
    });

    const regBeforeRot = registerForPush(machineA);
    await flush();
    assert.equal(typeof releaseInFlightRegPost, "function");
    pushTestControl.emitTokenRotation({ type: "android", data: "fcm-v3" });
    await flush();
    assert.equal(hostState.get("machine-b"), "ExponentPushToken[rot-v3]");
    assert.equal(hostState.get("machine-a"), "ExponentPushToken[rot-v2]");

    releaseInFlightRegPost();
    await regBeforeRot;
    await flush();
    assert.equal(hostState.get("machine-a"), "ExponentPushToken[rot-v3]");
    assert.deepEqual(
      delivered.filter(entry => entry.includes(":machine-a:")),
      [
        "POST:machine-a:ExponentPushToken[reg-before-v3]",
        "POST:machine-a:ExponentPushToken[rot-v3]",
      ],
    );
  } finally {
    await unregisterPush(machineA);
    await unregisterPush(machineB);
    t.mock.timers.reset();
    pushTestControl.reset();
  }
});

test("re-pairing the same profile with a new device key during rotation registers the new credential", { skip }, async t => {
  const { PUSH_ROTATION_RETRY_DELAYS_MS, pushTestControl, registerForPush, unregisterPush } = env!;
  pushTestControl.reset();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const hostByCredential = new Map<string, string>();
  const machineARepaired = { id: "machine-a", url: machineA.url, token: "tok-a-repaired" };
  try {
    pushTestControl.setApiHandler(async (connection, _path, init) => {
      const cred = `${connection.id}:${connection.token}`;
      const token = (init?.body as { token: string }).token;
      if (init?.method === "DELETE") {
        if (hostByCredential.get(cred) === token) hostByCredential.delete(cred);
      } else {
        hostByCredential.set(cred, token);
      }
      return {};
    });
    assert.equal(await registerForPush(machineA), "registered");
    assert.equal(await registerForPush(machineB), "registered");

    let failB = true;
    pushTestControl.setTokenFetcher(async options => ({
      data: options?.devicePushToken ? "ExponentPushToken[rot-cred]" : "ExponentPushToken[stale-cred]",
    }));
    pushTestControl.setApiHandler(async (connection, _path, init) => {
      const cred = `${connection.id}:${connection.token}`;
      const token = (init?.body as { token: string }).token;
      if (init?.method !== "DELETE" && connection.id === "machine-b" && failB) {
        throw new Error("machine-b offline");
      }
      if (init?.method === "DELETE") {
        if (hostByCredential.get(cred) === token) hostByCredential.delete(cred);
      } else {
        hostByCredential.set(cred, token);
      }
      return {};
    });

    pushTestControl.emitTokenRotation({ type: "android", data: "fcm-cred" });
    await flush();
    for (const delay of PUSH_ROTATION_RETRY_DELAYS_MS) {
      t.mock.timers.tick(delay);
      await flush();
    }
    assert.equal(hostByCredential.get("machine-a:tok-a"), "ExponentPushToken[rot-cred]");
    assert.equal(hostByCredential.get("machine-a:tok-a-repaired"), undefined);

    assert.equal(await registerForPush(machineARepaired), "registered");
    await flush();
    assert.equal(hostByCredential.get("machine-a:tok-a-repaired"), "ExponentPushToken[rot-cred]");

    let releaseBInFlight!: () => void;
    failB = false;
    const machineARepairedAgain = { id: "machine-a", url: machineA.url, token: "tok-a-repaired-2" };
    pushTestControl.setTokenFetcher(async options => ({
      data: options?.devicePushToken ? "ExponentPushToken[rot-cred-2]" : "ExponentPushToken[stale-cred-2]",
    }));
    pushTestControl.setApiHandler(async (connection, _path, init) => {
      const cred = `${connection.id}:${connection.token}`;
      const token = (init?.body as { token: string }).token;
      if (init?.method !== "DELETE" && connection.id === "machine-b" && token === "ExponentPushToken[rot-cred-2]") {
        await new Promise<void>(resolve => {
          releaseBInFlight = resolve;
        });
      }
      if (init?.method === "DELETE") {
        if (hostByCredential.get(cred) === token) hostByCredential.delete(cred);
      } else {
        hostByCredential.set(cred, token);
      }
      return {};
    });

    pushTestControl.emitTokenRotation({ type: "android", data: "fcm-cred-2" });
    await flush();
    assert.equal(typeof releaseBInFlight, "function");
    assert.equal(hostByCredential.get("machine-a:tok-a-repaired"), "ExponentPushToken[rot-cred-2]");

    assert.equal(await registerForPush(machineARepairedAgain), "registered");
    releaseBInFlight();
    await flush();
    t.mock.timers.tick(PUSH_ROTATION_RETRY_DELAYS_MS[0]!);
    await flush();
    assert.equal(hostByCredential.get("machine-a:tok-a-repaired-2"), "ExponentPushToken[rot-cred-2]");
  } finally {
    await unregisterPush(machineARepaired);
    await unregisterPush(machineB);
    t.mock.timers.reset();
    pushTestControl.reset();
  }
});
