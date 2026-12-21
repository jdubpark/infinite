export default function check({ files, inputs }) {
  const routes = JSON.parse(files["tests/fixtures/eval-handoff/routes.json"]);
  return Object.fromEntries(Object.entries(inputs).map(([key, expected]) => [key, routes[key] === expected]));
}
