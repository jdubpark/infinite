export default function reproduce({ capsule, files }) {
  const [path] = capsule.task.paths;
  const routes = JSON.parse(files[path]);
  routes.home = files["tests/fixtures/eval-handoff/prefix.txt"].trim() + "/home";
  return { edits: { [path]: JSON.stringify(routes) }, decision: "settled", usage: null };
}
