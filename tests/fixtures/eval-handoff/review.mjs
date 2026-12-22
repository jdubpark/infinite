export default function review({ capsule, files, base }) {
  const [path] = capsule.task.paths;
  const original = JSON.parse(base[path]);
  const routes = JSON.parse(files[path]);
  const preserved = Object.entries(original).every(([key, value]) => routes[key] === value);
  const allowed = Object.keys(routes).every(key => Object.hasOwn(original, key) || key === "home" || key === "help");
  return { verdict: preserved && allowed ? "approved" : "changes-requested", usage: null };
}
