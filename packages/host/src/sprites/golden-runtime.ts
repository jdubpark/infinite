import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";

const execute = promisify(execFile);

const pack = String.raw`
import gzip, io, json, pathlib, re, sys, tarfile

def checked(path):
    if path.resolve(strict=True) != pathlib.Path.cwd() / path:
        raise ValueError()
    return path

def put(name, data):
    info = tarfile.TarInfo(name)
    info.size = len(data)
    archive.addfile(info, io.BytesIO(data))

def files(source, target, suffixes):
    for path in sorted(checked(source).iterdir()):
        if path.name.startswith(".") or path.name == "node_modules":
            continue
        checked(path)
        name = target + "/" + path.name
        if path.is_dir():
            files(path, name, suffixes)
        elif path.suffix in suffixes or path.name == "package.json":
            if not path.is_file():
                raise ValueError()
            put(name, path.read_bytes())

host = pathlib.Path("packages/host")
dist = host / "dist"
for entry in ("sprites/runner.js", "sprites/sandbox.js", "team-entry.js", "team-report.js", "hook-relay.js"):
    if not checked(dist / entry).is_file():
        raise ValueError()
local = host / "node_modules/zod"
zod = local if local.exists() else pathlib.Path("node_modules/zod")
checked(zod / "package.json")
lock = json.loads(checked(pathlib.Path("package-lock.json")).read_bytes())["packages"]
dependencies = {}
packages = {"": {"dependencies": dependencies}}
for name in ("node-pty", "node-addon-api"):
    key = "node_modules/" + name
    pin = lock[key]
    version = pin["version"]
    integrity = pin["integrity"]
    if not re.fullmatch(r"\d+\.\d+\.\d+", version) or not re.fullmatch(r"sha512-[a-zA-Z0-9+/]{86}==", integrity):
        raise ValueError()
    dependencies[name] = version
    packages[key] = {"version": version, "integrity": integrity,
        "resolved": "https://registry.npmjs.org/" + name + "/-/" + name + "-" + version + ".tgz"}
    if pin.get("hasInstallScript") is True:
        packages[key]["hasInstallScript"] = True
packages["node_modules/node-pty"]["dependencies"] = {"node-addon-api": dependencies["node-addon-api"]}
with gzip.GzipFile(filename="", fileobj=sys.stdout.buffer, mode="wb", mtime=0, compresslevel=1) as compressed:
    with tarfile.open(fileobj=compressed, mode="w|") as archive:
        put(str(host / "package.json"), checked(host / "package.json").read_bytes())
        files(dist, str(dist), {".js"})
        files(zod, str(local), {".js", ".cjs"})
        put("native/package.json", json.dumps(packages[""]).encode())
        put("native/package-lock.json", json.dumps({"lockfileVersion": 3, "packages": packages}).encode())
`;

const python = "/usr/bin/python3";
const args = ["-I", "-S", "-c", pack];
const options = { env: {}, encoding: "buffer", maxBuffer: 64 * 1024 * 1024, timeout: 60_000 } as const;

export function goldenRuntime(root: string) {
  const archive = execFileSync(python, args, { ...options, cwd: root, stdio: "pipe" });
  return { archive, digest: createHash("sha256").update(archive).digest("hex") };
}

export async function runtimeDigest(root: string) {
  const { stdout } = await execute(python, args, { ...options, cwd: root });
  return createHash("sha256").update(stdout).digest("hex");
}
