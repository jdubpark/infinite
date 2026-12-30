import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";

function sample({ state, map, brief, proposal, context }) {
  state.host = "Portside · Offline sample";
  const libraries = new Map([["harbor", { revision: 3, briefs: [brief] }]]);
  const suggestions = new Map([[proposal.sessionId, proposal]]);
  const update = () => window.City.receive(structuredClone(state));

  function prompt(title, body, primary) {
    return new Promise(resolve => {
      const dialog = document.createElement("dialog");
      function add(tag, text, parent = dialog) {
        const el = document.createElement(tag);
        el.textContent = text;
        parent.append(el);
        return el;
      }
      add("h1", title);
      add("small", "Offline sample. Nothing is sent or saved outside this page.");
      add("p", body);
      const controls = add("div", "");
      add("button", primary ? "Cancel" : "Back to City", controls).onclick = () => dialog.close();
      if (primary) {
        const start = add("button", primary, controls);
        start.className = "primary";
        start.onclick = () => dialog.close("go");
      }
      dialog.onclose = () => { dialog.remove(); resolve(dialog.returnValue === "go"); };
      document.body.append(dialog);
      dialog.showModal();
    });
  }

  async function command(request) {
    const { action, projectId, id } = request;
    if (!libraries.has(projectId)) libraries.set(projectId, { revision: 0, briefs: [] });
    const library = libraries.get(projectId);
    switch (action) {
      case "map": return map;
      case "context": return { ...context, sessionId: id };
      case "library": return library;
      case "proposals": return { proposals: suggestions.has(id) ? [suggestions.get(id)] : [], partial: false };
      case "change": {
        const change = request.command;
        if (change.revision !== library.revision) throw new Error("Reopen this brief.");
        const previous = library.briefs.find(b => b.id === change.id);
        library.briefs = library.briefs.filter(b => b.id !== change.id);
        library.revision++;
        if (change.operation === "save") {
          library.briefs.push({ title: change.title, source: change.source, body: change.body, sessionId: change.sessionId || "",
            id: change.id || "sample-" + library.revision, revision: (previous?.revision || 0) + 1 });
        }
        return library;
      }
      case "review": {
        const refs = request.briefs.map(ref => library.briefs.find(b => b.id === ref.id && b.revision === ref.revision));
        if (refs.some(b => !b)) throw new Error("Reopen this brief.");
        const target = state.projects.find(p => p.id === projectId);
        const content = [target.name, request.area, request.proposal ? "Check this brief against its source." : request.goal,
          request.checks && "Acceptance checks\n" + request.checks, ...refs.map(b => [b.title, b.source, b.body].join("\n"))];
        if (!await prompt(request.title, content.filter(Boolean).join("\n\n"), "Simulate start")) return { cancelled: true };
        const next = "simulation-" + state.agents.length;
        const agent = { ...state.agents[0], id: next, sessionId: next, title: request.title, projectId, model: "Sample",
          state: "Working", activity: "Simulated work", updatedAt: new Date().toISOString() };
        state.agents.unshift(agent);
        if (request.proposal) {
          suggestions.set(next, { ...refs[0], body: refs[0].body + "\nVerify this behavior with an empty input.",
            sessionId: next, messageId: "offline-proposal" });
        }
        update();
        setTimeout(() => {
          Object.assign(agent, { state: "Waiting", activity: "Turn finished", updatedAt: new Date().toISOString() });
          update();
        }, 12000);
        return { kind: "session", id: next };
      }
      case "source":
        await prompt(library.briefs.find(b => b.id === id)?.source || "Source",
          "In the Mac app this opens the current file or folder in a read-only sheet. A line number highlights the linked passage.");
        return {};
      default:
        await prompt(state.agents.find(a => a.id === id)?.title || state.teams.find(t => t.id === id)?.title || "Desktop action",
          "This action opens the native Mac view. It requires a connection to Infinite Desktop.");
        return {};
    }
  }

  window.webkit = { messageHandlers: { city: { postMessage: async request => structuredClone(await command(request)) } } };
  update();
}

export async function makeCitySample(entry, fixtures) {
  const read = name => readFile(new URL(name, entry), "utf8");
  let html = await read("index.html");
  const names = Array.from(html.matchAll(/<script defer src="([a-z]+\.js)"><\/script>/g), m => m[1]);
  const script = [...await Promise.all(names.map(read)), "(" + sample.toString() + ")(" + JSON.stringify(fixtures) + ");"].join("\n");
  const css = await read("city.css") + [
    "dialog {color:inherit;background:var(--paper);width:min(560px,90vw);padding:24px;border:1px solid var(--line);border-radius:14px}",
    "dialog::backdrop {background:#0a14216b} dialog small {display:block;color:var(--orange);margin:8px 0 18px}",
    "dialog p {max-height:48vh;overflow-y:auto} dialog div {display:flex;justify-content:flex-end;gap:10px;margin-top:20px}",
  ].join("\n");
  const policy = value => "'sha256-" + createHash("sha256").update(value).digest("base64") + "'";
  html = html.replace("<title>City</title>", "<title>City · Offline sample</title>")
    .replace("script-src 'self'", "script-src " + policy(script)).replace("style-src 'self'", "style-src " + policy(css))
    .replace('<link rel="stylesheet" href="city.css">', () => "<style>" + css + "</style>")
    .replace(/<script defer src="[a-z]+\.js"><\/script>/g, "")
    .replace("</body>", () => "<script>" + script + "</script></body>");
  return html;
}
