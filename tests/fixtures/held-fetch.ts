import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { waitFor } from "../helpers.js";

export function holdFetch(directory: string) {
  const [script, hold, held] = ["hold-fetch.sh", "fetch-hold", "fetch-held"].map(name => join(directory, name)) as [string, string, string];
  writeFileSync(hold, "");
  writeFileSync(script, `hold=$1 held=$2
shift 2
case " $* " in *" fetch "*) : > "$held"; while [ -e "$hold" ]; do sleep 0.02; done ;; esac
exec "$@"
`);
  return {
    prefix: { command: "sh", args: [script, hold, held] },
    held: () => waitFor(async () => existsSync(held), Boolean, 20000),
    release: () => rmSync(hold),
  };
}
