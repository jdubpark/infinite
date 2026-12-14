import { isIP } from "node:net";
import { z } from "zod";

const family = z.enum(["ip", "ip6"]);
const target = z.strictObject({
  addr: z.enum(["127.0.0.1", "::1"]), port: z.int().min(1).max(65535), family: family.optional(),
});
const prefix = z.strictObject({ prefix: z.strictObject({ addr: z.string(), len: z.int().nonnegative() }) });
const address = z.strictObject({ payload: z.strictObject({ protocol: family, field: z.enum(["daddr", "saddr"]) }) });
const meta = z.strictObject({ meta: z.strictObject({ key: z.enum(["oifname", "l4proto"]) }) });
const match = z.strictObject({
  op: z.enum(["==", "!=", "in"]), left: z.union([address, meta]), right: z.unknown(),
});
const statement = z.record(z.string(), z.unknown()).refine(entry => Object.keys(entry).length === 1);
const rule = z.object({
  table: z.string().min(1), family: z.string().min(1), chain: z.string().min(1), expr: z.array(statement).min(1),
});
const ruleset = z.strictObject({ nftables: z.array(statement) });
const failure = () => new Error("Sandbox lockdown failed");

type Route = { family: "ip" | "ip6"; prefix: string; port: number; addr: string };

function routeOf({ family, expr }: z.infer<typeof rule>): Route {
  const { addr, port, family: explicit } = target.parse(expr.at(-1)?.dnat);
  const protocol = addr === "::1" ? "ip6" : "ip";
  if ((explicit ?? family) !== protocol || (family !== protocol && family !== "inet")) throw failure();
  let destination: string | undefined;
  let tcp = false;
  for (const statement of expr.slice(0, -1)) {
    const { left, op, right } = match.parse(statement.match);
    if ("meta" in left) {
      if (op !== "==") throw failure();
      if (left.meta.key === "l4proto") {
        if (tcp || (right !== "tcp" && right !== 6)) throw failure();
        tcp = true;
      } else if (right !== "lo") throw failure();
      continue;
    }
    const { prefix: { addr: network, len } } = prefix.parse(right);
    const v6 = protocol === "ip6";
    if (left.payload.protocol !== protocol || network.includes("%") || isIP(network) !== (v6 ? 6 : 4)
      || len > (v6 ? 128 : 32)) throw failure();
    if (left.payload.field === "saddr") {
      if (op !== "!=") throw failure();
    } else {
      if (destination || op === "!=") throw failure();
      destination = network + "/" + len;
    }
  }
  if (!tcp || !destination) throw failure();
  return { family: protocol, prefix: destination, port, addr };
}

export function parseRuleset(text: string) {
  try {
    let targets = 0;
    const data: unknown = JSON.parse(text, (key, value) => {
      if (key === "dnat") targets++;
      return value;
    });
    const routes = new Map<string, Route>();
    const filter: Record<string, unknown>[] = [];
    let dial = false;
    for (const entry of ruleset.parse(data).nftables) {
      const [[kind, value]] = Object.entries(entry);
      const item = z.record(z.string(), z.unknown()).parse(value);
      if (item.family === "inet" && (kind === "table" ? item.name : item.table) === "infinite") filter.push(entry);
      if (kind !== "rule") continue;
      const current = rule.parse(item);
      if (!current.expr.some(part => Object.hasOwn(part, "dnat"))) continue;
      const route = routeOf(current);
      targets--;
      if (current.family === "ip" && current.table === "s2dial" && current.chain === "output"
        && route.prefix === "198.18.0.0/15") dial = true;
      routes.set(JSON.stringify(route), route);
    }
    if (!dial || targets !== 0) throw failure();
    return { routes: [...routes.values()].sort((a, b) => a.prefix.localeCompare(b.prefix) || a.port - b.port), filter };
  } catch {
    throw failure();
  }
}

export function policy(routes: Route[], uid: number) {
  const ports = [...new Set(routes.map(route => route.port))].sort((a, b) => a - b);
  const prefixes = new Map(routes.map(({ prefix, family }) => [prefix, family] as const));
  const probes = [{ host: "198.18.0.1", port: 80 }];
  const rule = "add rule inet infinite out meta skuid " + uid;
  const lines = [
    "add table inet infinite",
    "delete table inet infinite",
    "add table inet infinite",
    "add chain inet infinite out { type filter hook output priority 10; policy accept; }",
  ];
  for (const [prefix, family] of prefixes) {
    lines.push(`${rule} ct original ${family} daddr ${prefix} reject`);
    if (family === "ip6") {
      const [addr, length] = prefix.split("/");
      probes.push({ host: addr.endsWith("::") && Number(length) < 128 ? addr + "1" : addr, port: 80 });
    }
  }
  lines.push(`${rule} tcp dport { ${ports.join(", ")} } reject`);
  return { input: lines.join("\n") + "\n", ports, probes, prefixes, uid };
}

const guard = z.object({
  match: z.object({ op: z.enum(["==", "in"]), left: statement, right: z.unknown() }),
});

export function requireFilter(filter: Record<string, unknown>[], { uid, prefixes, ports }: ReturnType<typeof policy>) {
  const tables = filter.filter(item => item.table);
  const chains = filter.filter(item => item.chain);
  const rules = filter.filter(item => item.rule);
  if (tables.length !== 1 || chains.length !== 1 || rules.length !== prefixes.size + 1) throw failure();
  z.object({
    name: z.literal("out"), type: z.literal("filter"), hook: z.literal("output"),
    prio: z.literal(10), policy: z.literal("accept"),
  }).parse(chains[0].chain);
  const missing = new Set(prefixes.keys());
  for (const item of rules) {
    const { chain, expr } = rule.parse(item.rule);
    if (chain !== "out" || expr.length !== 3 || !Object.hasOwn(expr[2], "reject")) throw failure();
    const owner = guard.parse(expr[0]).match;
    z.object({ key: z.literal("skuid") }).parse(owner.left.meta);
    if (owner.op !== "==" || owner.right !== uid) throw failure();
    const { left, right } = guard.parse(expr[1]).match;
    if (left.ct) {
      const ct = z.object({ key: z.enum(["ip daddr", "ip6 daddr"]), dir: z.literal("original") }).parse(left.ct);
      const { addr, len } = prefix.parse(right).prefix;
      const network = addr + "/" + len;
      if (!missing.delete(network) || ct.key !== prefixes.get(network) + " daddr") throw failure();
    } else {
      z.object({ protocol: z.literal("tcp"), field: z.literal("dport") }).parse(left.payload);
      const values = typeof right === "number" ? [right] : z.object({ set: z.array(z.int()) }).parse(right).set;
      if (values.length !== ports.length || values.sort((a, b) => a - b).some((value, i) => value !== ports[i])) throw failure();
    }
  }
  if (missing.size) throw failure();
}
