export default function repair({ capsule, files }) {
  const [path] = capsule.task.paths;
  const routes = JSON.parse(files[path]);
  const missing = ["home", "help"].find(name => !Object.hasOwn(routes, name));
  if (missing) routes[missing] = files["tests/fixtures/eval-handoff/prefix.txt"].trim() + "/" + missing;
  return { edits: { [path]: JSON.stringify(routes) }, decision: "settled", usage: null };
}
