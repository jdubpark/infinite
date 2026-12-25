(() => {
    "use strict";
    const { $, byID, nameOf, count, date, node, group, icon, sub, warn, btn, thumbnail, row, section, toggle, field, toast } = CityUI;
    const { hash } = CityLandscape;
    const { World, Plan } = CityWorld;
    const world = new World($("world"), $("mini"), pick, zoom => {
        $("in").disabled = zoom >= 3.09;
        $("out").disabled = zoom <= .106;
    });
    const region = new Plan();
    const pageSize = 1024;
    let ordered = [], mapPage = 0;
    const districts = new Map();
    const layers = { names: true, people: true, links: false, paused: false };
    let data = { projects: [], agents: [], recent: [], teams: [], missions: [] };
    let projectID = "";
    let district;
    let stack = [];
    let placing = false;
    let reviewing = false;
    const project = () => data.projects.find(byID(projectID));
    const here = item => !projectID || item.projectId === projectID;
    const current = () => stack[stack.length - 1];
    const agents = () => data.agents.filter(here);
    const findAgent = id => data.agents.find(byID(id)) || data.recent.find(byID(id));
    const teams = () => data.teams.filter(here);
    const needs = () => [...agents().filter(a => a.needsInput), ...teams().filter(t => t.needsInput)];
    const editable = () => data.connected && data.owner && data.sessionsFresh;
    const canBuild = () => editable() && !data.pending && (!projectID || !project()?.halted && projectID.length <= 80);
    const areas = () => district?.map?.areas || [];
    const briefs = () => district?.library?.briefs || [];
    const codeName = path => path === "." ? "Repository root" : path;
    const codeKinds = ["workshop", "lab", "studio", "tower", "terminal", "greenhouse", "mill", "signal"];
    function kindFor(id) {
        const name = id.toLowerCase().split("/").pop();
        if (/^(tests?|specs?|qa|search)$/.test(name)) return "lab";
        if (/^(data|storage|db|database|cache|build|core)$/.test(name)) return "mill";
        if (/^(media|design|locales|assets|public|images|photos|maps)$/.test(name)) return "greenhouse";
        if (/^(network|events|relay|api|server|sync|dispatch|socket)$/.test(name)) return "signal";
        if (/^(docs?|wiki|guides?|help)$/.test(name)) return "library";
        if (/^(views|web|ui|screens|frontend|client|desktop|mobile)$/.test(name)) return "studio";
        if (/^(scripts|tools|tasks|jobs|workers)$/.test(name)) return "workshop";
        return codeKinds[hash(id) % codeKinds.length];
    }
    const emptyDraft = () => ({ title: "", goal: "", checks: "", area: "", refs: new Map(), plot: null });
    const byProject = id => a => a.projectId === id;
    const asLot = p => p ? { slot: p.slot, u: p.u, v: p.v } : null;
    const mappedTo = path => areas().filter(area => area.id === "." && !path.includes("/") || area.id !== "other" &&
        (path === area.id || path.startsWith(area.id + "/"))).sort((a, b) => b.id.length - a.id.length)[0];

    async function request(action, fields = {}, id = projectID) {
        const bridge = window.webkit?.messageHandlers?.city;
        if (!bridge) throw new Error("Open City in Infinite Desktop.");
        const version = data.projects.find(byID(id))?.version;
        return bridge.postMessage({ action, projectId: id, ...version && { version }, ...fields });
    }
    function send(action, id, repo = projectID) {
        return request(action, { id }, repo).catch(e => toast(e.message || String(e)));
    }

    function enter(id, target = "overview") {
        if (!data.projects.some(byID(id))) return;
        if (projectID !== id) releaseDetails();
        mapPage = Math.max(0, Math.floor(ordered.findIndex(byID(id)) / pageSize));
        projectID = id;
        if (!districts.has(id)) {
            districts.set(id, {
                plan: new Plan(), draft: emptyDraft(), sites: new Map(), map: null,
                library: null, touched: null, suggestions: null, edit: null, pending: new Map(),
            });
        }
        district = districts.get(id);
        stack = [];
        placing = false;
        $("search").value = "";
        if (target === "build") startBuild();
        else if (target) show(target);
        else render();
        if (data.connected) {
            load("map");
            if (data.owner) load("library");
        }
    }

    function releaseDetails() {
        if (!district) return;
        district.pending.clear();
        district.library = null;
        district.suggestions = null;
        district.touched = null;
    }

    function leave() {
        releaseDetails();
        projectID = "";
        district = null;
        close();
    }

    function show(kind, id = "", push = false, options = {}) {
        const page = { kind, id, ...options };
        if (push && current()) stack.push(page);
        else stack = [page];
        if (kind !== "search") $("search").value = "";
        placing = false;
        $("details").scrollTop = 0;
        render();
        if (kind === "agent") {
            const agent = findAgent(id);
            if (agent?.sessionId && data.sessionsFresh) load("context", agent.sessionId);
        }
        if (kind === "proposals") load("proposals", id);
    }

    function close() {
        stack = [];
        placing = false;
        $("search").value = "";
        render();
    }

    function back() {
        if (placing && district?.draft.plot) { show("draft"); world.focus("draft"); return; }
        if (stack.length < 2) { close(); return; }
        stack.pop();
        render();
    }

    async function load(action, id = "") {
        const d = district;
        if (!d || !data.connected || !projectID) return;
        if (action === "map" && projectID.length > 80) {
            d.map = { state: "unsupported" };
            render();
            return;
        }
        if (d.pending.get(action)?.id === id || action === "library" && d.saving) return;
        const pending = { id };
        d.pending.set(action, pending);
        const repository = projectID;
        if (action === "proposals") d.suggestions = null;
        if (action === "context" && d.touched?.sessionId !== id) d.touched = null;
        d[action + "Error"] = "";
        try {
            const value = await request(action, { id });
            if (districts.get(repository) !== d || !data.connected || pending !== d.pending.get(action)) return;
            if (action === "proposals") d.suggestions = { ...value, sessionId: id };
            else if (action === "context") {
                const first = id !== d.touched?.sessionId;
                d.touched = value;
                if (first && district === d && current()?.kind === "agent" && findAgent(current().id)?.sessionId === id) {
                    redraw();
                    world.focus(world.scene.selected);
                }
            }
            else d[action] = value;
        } catch (e) {
            if (pending !== d.pending.get(action)) return;
            d[action + "Error"] = e.message || String(e);
            if (action === "context") d.touched = null;
            else if (action === "library") d.library = null;
            else if (action === "map") d.map = null;
        } finally {
            if (pending === d.pending.get(action)) {
                d.pending.delete(action);
                if (district === d) render(true);
            }
        }
    }

    function makeScene() {
        const plots = [];
        const links = [];
        const people = agents();
        const page = current();
        const selected = page?.id || "";
        const openAgent = page?.kind === "agent" && findAgent(selected);
        const observed = openAgent && district?.touched?.sessionId === openAgent.sessionId ? district.touched : null;
        const paths = observed?.observable ? observed.files.slice().sort((a, b) => b.lastAt.localeCompare(a.lastAt)) : [];
        const touched = new Set(paths.map(f => mappedTo(f.path)?.id).filter(Boolean));
        if (page?.kind === "team") {
            const team = teams().find(byID(selected));
            for (const path of team?.changes?.paths || []) {
                const area = mappedTo(path);
                if (area) touched.add(area.id);
            }
        }
        const targets = new Map();
        if (!projectID) {
            for (const p of ordered.slice(mapPage * pageSize, (mapPage + 1) * pageSize)) {
                const local = people.filter(byProject(p.id));
                const runs = data.teams.filter(byProject(p.id));
                const busy = local.filter(a => a.active && a.state === "Working").length;
                const alert = local.some(a => a.needsInput) || runs.some(t => t.needsInput) || p.halted;
                const key = "repo/" + p.id;
                const kind = runs.some(t => t.working) ? "site" : plots.length === 0 ? "hall" : kindFor(p.id);
                const review = data.teamsFresh && runs.some(t => t.status === "ready-for-review");
                plots.push({ key, repo: p.id, name: p.name, kind, busy, alert, review });
                for (const a of local) targets.set(a.id, key);
            }
            if (plots.length && plots.length < 7) {
                plots.push({ key: "agents", name: "Agents", kind: "terminal" });
                if (data.owner) plots.push({ key: "library", name: "Library", kind: "library" });
                plots.push({ key: "directory", name: "Projects", kind: "tower" });
            }
        } else {
            plots.push({ key: "overview", name: project()?.name || "Project", kind: "hall", primary: true });
            if (data.owner) plots.push({ key: "library", name: "Library", kind: "library", primary: true });
            plots.push({ key: "agents", name: "Agents", kind: "terminal", primary: true });
            const draft = district.draft;
            if (draft.plot) plots.push({ key: "draft", name: draft.title.trim() || "Blueprint", preferred: draft.plot, kind: "plan", primary: true });
            const represented = new Set();
            for (const t of teams()) {
                if (!t.working && !t.needsInput && !["ready-for-review", "blocked", "paused", "merged"].includes(t.status) && !district.sites.has("team/" + t.id)) continue;
                if (t.status === "merged" && plots.length > 13) continue;
                const key = "team/" + t.id;
                const kind = t.working ? "site" : t.status === "ready-for-review" ? "lab" : "studio";
                plots.push({ key, name: nameOf(t), team: t.id, kind, alert: t.needsInput || data.teamsFresh && t.status === "blocked",
                    review: data.teamsFresh && t.status === "ready-for-review", preferred: district.sites.get(key)?.plot });
                represented.add(key);
                for (const a of people) if (a.teamId === t.id) targets.set(a.id, key);
            }
            const sites = new Map(district.sites);
            for (const a of people.filter(a => !a.teamId).slice(0, 64)) {
                const key = "session/" + a.id;
                if (!sites.has(key)) sites.set(key, { id: a.id, name: nameOf(a), kind: "session" });
            }
            for (const [key, site] of sites) {
                if (represented.has(key)) continue;
                const a = site.kind === "session" && findAgent(site.id);
                const active = a?.active && a.state === "Working";
                plots.push({ key, name: a ? nameOf(a) : site.name, kind: active ? "site" : "workshop",
                    site, preferred: site.plot, alert: a?.needsInput, review: data.sessionsFresh && a?.activity === "Turn finished" });
                if (a) targets.set(a.id, key);
            }
            for (const a of areas()) {
                const kind = kindFor(a.id);
                plots.push({ key: "area/" + a.id, area: a.id, name: codeName(a.id), kind, mark: touched.has(a.id) });
            }
            if (openAgent && touched.size) targets.set(openAgent.id, "area/" + touched.values().next().value);
            if (layers.links && !placing && page?.kind !== "draft" && district.map?.links) {
                for (const l of district.map.links) links.push({ source: "area/" + l.source, target: "area/" + l.target });
            }
        }
        const layout = district?.plan || region;
        const vacant = projectID && canBuild() ? (placing ? 5 : district.draft.plot ? 0 : 1) : 0;
        const blocks = layout.arrange(plots, vacant);
        const priority = a => openAgent?.id === a.id ? 2 : Number(a.needsInput);
        const agentsOnMap = layers.people ? people.filter(a => a.active || a.needsInput).sort((a, b) => priority(b) - priority(a)).map(a => ({
            ...a, key: "agent/" + a.id, agent: a.id, name: nameOf(a), target: targets.get(a.id) || "agents",
        })) : [];
        const highlight = page?.kind === "area" || page?.kind === "team" ? page.kind + "/" + selected :
            page?.kind === "agent" ? targets.get(selected) || "agents" : page?.kind;
        return { id: projectID || "/" + mapPage, plots: blocks, links, agents: agentsOnMap, placing,
            selected: highlight, person: openAgent ? "agent/" + openAgent.id : "",
            paused: layers.paused || !data.connected, showNames: layers.names };
    }

    function pick(p) {
        if (p.repo) {
            if (current()?.kind === "choose") enter(p.repo, current().id);
            else enter(p.repo);
        } else if (p.free && canBuild()) place(p);
        else if (p.agent) inspectAgent(p.agent);
        else if (p.team) inspectTeam(p.team);
        else if (p.site) {
            if (p.site.kind === "team" && data.teams.some(byID(p.site.id))) inspectTeam(p.site.id);
            else if (findAgent(p.site.id)) inspectAgent(p.site.id);
            else toast("The host accepted this request. Its details aren’t in the current list.");
        } else if (p.area) inspectArea(p.area);
        else if (p.key === "library" || p.key === "agents") { if (!$(p.key).disabled) tool(p.key); }
        else if (["directory", "overview", "draft"].includes(p.key)) show(p.key);
    }

    function inspectAgent(id, push = false) {
        const a = findAgent(id);
        if (!a) return;
        if (a.projectId !== projectID) enter(a.projectId, "");
        show("agent", id, push);
        world.focus(world.scene.selected);
    }

    function inspectTeam(id, push = false) {
        const t = data.teams.find(byID(id));
        if (!t) return;
        if (t.projectId !== projectID) enter(t.projectId, "");
        show("team", id, push);
        world.focus("team/" + id);
    }

    function inspectArea(id, push = false) {
        show("area", id, push);
        world.focus("area/" + id);
    }

    function startBuild() {
        if (!canBuild()) { toast("Start work as the owner in an available project."); return; }
        if (!projectID) { show("choose", "build"); return; }
        if (district.draft.plot) { show("draft"); world.focus("draft"); return; }
        choosePlot();
    }

    function choosePlot() {
        if (!projectID || !canBuild()) return;
        stack = [];
        $("search").value = "";
        placing = true;
        render();
        const first = world.scene.plots.find(p => p.free);
        if (first) world.focus(first.key);
    }

    function place(p) {
        if (!projectID || !canBuild()) return;
        district.draft.plot = asLot(p);
        show("draft");
        world.focus("draft");
    }

    function tool(name) {
        if (current()?.kind === name || name === "build" && (placing || current()?.kind === "draft")) { close(); return; }
        if (name === "build") startBuild();
        else if (name === "library" && !projectID) show("choose", "library");
        else {
            show(name);
            if (name === "library" && data.connected) load("library");
        }
    }

    function list(items, empty, format) {
        if (!items.length) return sub(empty);
        const root = group("list");
        let end = 0;
        function append() {
            const start = end;
            end = Math.min(start + 40, items.length);
            for (let i = start; i < end; i++) root.append(format(items[i]));
            if (end < items.length) {
                const more = btn("Show more", () => { more.remove(); append(); });
                root.append(more);
            }
        }
        append();
        return root;
    }

    function projectRow(p, action) {
        const n = data.agents.filter(byProject(p.id)).length;
        const t = data.teams.filter(byProject(p.id)).filter(a => a.working).length;
        const detail = p.halted ? "On hold" : [n && count(n, "agent"), t && count(t, "team")].filter(Boolean).join(", ");
        const b = row(p.name, detail, () => enter(p.id, action || "overview"), "city", p.halted);
        b.disabled = action === "build" && (p.halted || p.id.length > 80);
        return b;
    }

    function agentRow(a) {
        return row(nameOf(a), [a.role, a.state, !projectID && data.projects.find(byID(a.projectId))?.name].filter(Boolean).join(" / "),
            () => inspectAgent(a.id, true), thumbnail("person", "agent/" + a.id, a.state), a.needsInput);
    }

    function teamRow(t) {
        return row(nameOf(t), t.label || "Unknown status", () => inspectTeam(t.id, true), t.working ? "build" : "file", t.needsInput);
    }

    function mapStatus() {
        if (!data.connected) return "Offline. Map details may be outdated.";
        if (district.mapError) return "Couldn’t load the code map.";
        if (!district.map) return "Reading the code map…";
        if (district.map.state === "unsupported") return "This project ID exceeds the host’s map limit.";
        if (district.map.state === "folders") {
            const reason = district.map.graph.state === "disabled" ? "Code mapping is off." : "No code map available.";
            return reason + (district.map.truncated.areas ? " Showing some top-level folders." : " Showing top-level folders.");
        }
        if (district.map.state === "disabled") return "Code mapping is off for this project.";
        if (district.map.state === "unavailable") return district.map.reason === "too-large" ?
            "This code map exceeds the host’s size limit." : "The host hasn’t built a code map yet.";
        const partial = district.map.truncated?.areas || district.map.truncated?.links;
        return (partial ? "Partial map" : "Map") + " from " + date(district.map.builtAt) + " at " + district.map.head.slice(0, 8);
    }

    function projectPanel(p) {
        const work = teams();
        const missions = data.missions.filter(m => p.groupId && m.groupId === p.groupId);
        const info = section("", group("inline spread",
            btn(count(agents().length, "agent"), () => show("agents", "", true), "", "agent"),
            p.groupId && btn("Workspace", () => send("understand"), "link")));
        if (p.halted) info.append(warn("The host has paused work on this repository."));
        if (p.id.length > 80) info.append(warn("The host can’t start new work with this project ID."));
        if (canBuild()) info.append(btn(district.draft.plot ? "Resume blueprint" : "Place a blueprint", startBuild, "primary", "build"));
        const rows = [info];
        if (work.length) rows.push(section("Teams", list(work, "", teamRow)));
        if (missions.length) rows.push(section("Workspace missions", !data.boardFresh && warn("Mission list may be outdated."),
            list(missions, "", m => row(nameOf(m), [m.label, m.detail].filter(Boolean).join(" / "), () => send("mission", m.id), "list"))));
        rows.push(section("Code areas", sub(mapStatus()), btn("Refresh map", () => load("map"), "link", "refresh"),
            list(areas(), "", a => row(codeName(a.id), a.files == null ? "" : count(a.files, "file"), () => inspectArea(a.id, true), "file"))));
        return rows;
    }

    function areaPanel(id) {
        const area = areas().find(byID(id));
        if (!area) return [sub("This area is no longer in the map.")];
        const related = new Map();
        for (const { source, target, weight } of district.map.links) {
            const neighbor = source === id ? target : target === id ? source : "";
            if (neighbor && neighbor !== id) related.set(neighbor, (related.get(neighbor) || 0) + weight);
        }
        const attach = btn("Plan work here", () => {
            district.draft.area = id;
            if (district.draft.plot) show("draft");
            else startBuild();
        }, "primary", "build");
        const summary = area.files == null ? sub(id === "." ? "Repository root" : "Project folder") :
            group("stack", node("p", count(area.files, "file")), sub(count(area.symbols, "symbol")));
        const side = section("", group("inline", thumbnail(kindFor(id), "area/" + id), summary),
            sub(mapStatus()), canBuild() && attach, data.owner && id !== "other" &&
                btn("Write a brief", () => editBrief(null, id === "." ? id : id + "/"), "", "library"));
        const rows = [side];
        const saved = briefs().filter(b => mappedTo(b.source.split(":")[0])?.id === id);
        if (saved.length) rows.push(section("Briefs", list(saved, "", briefRow)));
        if (related.size) rows.push(section("Connected areas", toggle("Draw connections", layers.links, v => { layers.links = v; redraw(); }),
            list([...related].sort((a, b) => b[1] - a[1]), "", ([key, value]) =>
                row(codeName(key), "Link weight " + value, () => inspectArea(key, true), "link"))));
        return rows;
    }

    function agentPanel(a) {
        const rows = [section("", group("inline", thumbnail("person", "agent/" + a.id, a.state),
            group("stack", node("h2", a.state), sub([a.role, a.model].filter(Boolean).join(" / ")))),
            a.activity && node("p", a.activity), a.updatedAt && sub("Last activity " + date(a.updatedAt)))];
        const actions = group("inline");
        if (a.sessionId) {
            const chat = btn("Chat", () => send("chat", a.sessionId), "primary", "chat");
            const open = btn("Open session", () => send("session", a.sessionId));
            chat.disabled = open.disabled = !data.sessionsFresh;
            actions.append(chat, open);
        }
        if (a.teamId) actions.append(btn("Team", () => inspectTeam(a.teamId, true)));
        rows.push(actions);
        if (!a.sessionId) { rows.push(sub("No session is attached to this agent.")); return rows; }
        if (data.owner && !a.teamId) rows.push(btn("Review brief proposals", () => show("proposals", a.sessionId, true), "", "library"));
        const files = section("Recorded file activity");
        const value = district.touched;
        if (!data.sessionsFresh) files.append(warn("Session activity is unavailable."));
        else if (district.contextError) files.append(warn("Couldn’t read file activity."), btn("Retry", () => load("context", a.sessionId)));
        else if (!value || value.sessionId !== a.sessionId) files.append(sub("Reading file activity…"));
        else if (!value.observable) files.append(sub("This provider doesn’t report the files it uses."));
        else {
            if (!value.complete || value.truncated) files.append(warn("The host has only part of this session’s activity."));
            if (value.graphQueries) files.append(sub(count(value.graphQueries, "graph query").replace("querys", "queries")));
            const sorted = value.files.slice().sort((a, b) => b.lastAt.localeCompare(a.lastAt));
            files.append(list(sorted, "No file activity recorded.", f =>
                row(f.path, count(f.reads, "read") + ", " + count(f.edits, "edit"), () => show("file", f.path, true, { file: f }), "file")));
        }
        rows.push(files);
        return rows;
    }

    function filePanel(file) {
        const area = mappedTo(file.path);
        return [node("p", count(file.reads, "read") + ", " + count(file.edits, "edit")), sub("Observed " + date(file.lastAt)),
            area && btn("Go to " + codeName(area.id), () => inspectArea(area.id, true), "", "focus"),
            data.owner && btn("Write a brief", () => editBrief(null, file.path), "primary", "library")];
    }

    function teamPanel(t) {
        const members = agents().filter(a => a.teamId === t.id);
        const rows = [section("", node("h2", t.label || "Unknown status"), t.branch && node("p", t.branch),
            t.updatedAt && sub("Updated " + date(t.updatedAt)),
            data.teamsFresh ? btn("Open team", () => send("team", t.id), "primary") : warn("Team details may be outdated."))];
        if (t.stages?.length) {
            const stages = group("stages");
            for (const s of t.stages) {
                const step = node("span", s.name, s.state);
                step.setAttribute("aria-label", s.name + ", " + s.state);
                step.title = s.name + " · " + s.state;
                stages.append(step);
            }
            const review = t.verdict && node("p", "Reviewer verdict · " + t.verdict.replaceAll("-", " "));
            rows.push(section("Revision " + t.revision, stages, review));
        }
        rows.push(section("Host checks", t.checks.length ? group("stack", ...t.checks.map(check =>
            group("inline spread", node("span", check.name), sub(check.status || "Unknown")))) : sub("No checks reported.")));
        if (t.changes?.paths.length || t.changes?.truncated) {
            rows.push(section("Reported changes", t.changes.truncated && warn("Only some paths are shown."),
                list(t.changes.paths, "", path => {
                    const area = mappedTo(path);
                    return area ? row(path, "", () => inspectArea(area.id, true), "file") : node("p", path);
                })));
        }
        if (members.length) rows.push(section("Agents", list(members, "", agentRow)));
        return rows;
    }

    function libraryError() {
        if (!data.connected || !data.owner) return [warn("Connect as the owner to open the library.")];
        if (district.libraryError) return [warn(district.libraryError), btn("Reload library", () => load("library"))];
        if (!district.library) return [sub("Opening library…")];
        return null;
    }

    function briefRow(b) {
        return row(b.title, b.source, () => show("brief", b.id, true), "file");
    }

    function libraryPanel() {
        const error = libraryError();
        if (error) return error;
        const sessions = [...agents(), ...data.recent.filter(here)].filter(a => a.sessionId && !a.teamId);
        const edit = district.edit;
        const resume = edit && btn("Resume edit", () => show("edit", edit.id, true), "primary");
        const rows = [sub("Saved on this Mac for " + project().name + "."), resume || btn("New brief", () => editBrief(), "primary", "plus"),
            list(briefs(), "Write a brief to reuse repository context in a blueprint.", briefRow)];
        if (sessions.length && briefs().length) {
            rows.push(section("Check for proposals", list(sessions, "", a =>
                row(nameOf(a), a.state, () => show("proposals", a.sessionId, true), "agent"))));
        }
        return rows;
    }

    function sourceLink(brief) {
        if (brief.messageId) return node("p", brief.source, "value");
        return btn(brief.source, () => request("source", { id: brief.id, revision: brief.revision })
            .catch(e => toast(e.message || String(e))), "link", "file");
    }

    function briefPanel(brief) {
        if (!brief) return [sub("This brief is no longer available.")];
        const attached = district.draft.refs.get(brief.id) === brief.revision;
        const action = btn(attached ? "Open blueprint" : "Attach to blueprint", () => {
            district.draft.refs.set(brief.id, brief.revision);
            startBuild();
        }, "primary", "build");
        const ask = btn("Ask an agent to review", () => review(brief), "", "agent");
        ask.disabled = reviewing || !canBuild();
        const rows = [section("", sourceLink(brief), node("p", brief.body), sub("Revision " + brief.revision)),
            canBuild() && action, ask, group("inline", btn("Edit brief", () => editBrief(brief)),
                btn("Remove…", () => show("remove", brief.id, true), "danger"))];
        const area = mappedTo(brief.source.split(":")[0]);
        if (area) rows.push(btn("Go to " + codeName(area.id), () => inspectArea(area.id, true), "link", "focus"));
        if (brief.sessionId) rows.push(btn("View source session", () => send("session", brief.sessionId), "link"));
        return rows;
    }

    function editBrief(brief, source = "") {
        if (!district.library) { show("library"); load("library"); return; }
        const existing = district.edit;
        const id = brief?.id || "";
        if (existing && (existing.id !== id || source && source !== existing.source)) {
            show("edit", existing.id, true);
            toast("Finish or cancel this edit first.");
            return;
        }
        if (!existing) {
            district.edit = { id, source: brief?.source || source, title: brief?.title || "", body: brief?.body || "",
                revision: district.library.revision, operation: "save" };
        }
        show("edit", id, true);
    }

    function editorPanel() {
        const b = district.edit;
        if (!b || !district.library) return [warn("Reopen the library before editing.")];
        const save = btn(district.saving ? "Saving…" : "Save brief", () => change({ ...b }), "primary");
        const stale = b.revision !== district.library.revision;
        save.disabled = !!district.saving || stale;
        return [stale && warn("The library changed. Copy any edits to keep, then cancel and reopen this brief."),
            field("Title", b, "title", 100), field("Repository source", b, "source", 300, 0, "src/reader.ts:24 or src/"),
            field("Context", b, "body", 6000, 9), group("inline", btn("Cancel", () => { district.edit = null; back(); }), save)];
    }

    async function change(command, messageId) {
        const d = district;
        if (!d || d.saving) return;
        if (!editable()) { toast("Reconnect as the owner before changing the library."); return; }
        if (command.operation === "save" && (!command.title.trim() || !command.body.trim() || !command.source.trim())) {
            toast("Add a title, repository source and context.");
            return;
        }
        const repository = projectID, page = current(), saving = {};
        d.saving = saving;
        d.pending.delete("library");
        render(true);
        try {
            const value = await request("change", messageId ? { command, messageId } : { command });
            if (!data.connected || !data.owner || districts.get(repository) !== d || d.saving !== saving) return;
            d.library = value;
            d.libraryError = "";
            d.pending.delete("proposals");
            d.suggestions = null;
            if (page.kind === "edit" && d.edit?.id === command.id) d.edit = null;
            if (district !== d || current() !== page) return;
            show("library");
            toast(command.operation === "remove" ? "Brief removed." : command.sessionId ? "Proposal accepted." : "Brief saved.");
        } catch (error) { if (district === d) toast(error.message || String(error)); }
        finally {
            if (d.saving === saving) d.saving = null;
            if (district === d) render(true);
        }
    }

    function proposalPanel(id) {
        const unavailable = libraryError();
        if (unavailable) return unavailable;
        const session = [...data.agents, ...data.recent].find(a => a.sessionId === id && here(a));
        const reply = district.suggestions;
        const rows = [sub(session ? nameOf(session) : "Selected session"),
            group("inline", btn("Check replies", () => { load("proposals", id); render(); }, "", "refresh"),
                btn("Open session", () => send("session", id)))];
        if (district.proposalsError) return [...rows, warn(district.proposalsError)];
        if (!reply || reply.sessionId !== id) return [...rows, sub("Checking recent replies…")];
        if (reply.partial) rows.push(warn("Only part of the session could be checked."));
        if (!reply.proposals.length) rows.push(sub("No proposal found in recent replies."));
        for (const proposal of reply.proposals) {
            const original = briefs().find(byID(proposal.id));
            const canApply = original?.revision === proposal.revision;
            const candidate = section("Proposed change", node("h3", proposal.title), sourceLink(proposal), node("p", proposal.body));
            if (original) rows.push(section("Current brief", node("h3", original.title), sourceLink(original), node("p", original.body)));
            rows.push(candidate);
            if (!canApply) { rows.push(warn("This proposal refers to a different revision.")); continue; }
            const { title, source, body, sessionId } = proposal;
            const version = district.library.revision;
            const accept = btn("Accept update", () => change({
                operation: "save", revision: version, id: original.id, title, source, body, sessionId,
            }, proposal.messageId), "primary");
            accept.disabled = !editable() || !!district.saving;
            rows.push(group("inline", btn("Dismiss", () => {
                reply.proposals = reply.proposals.filter(p => p.messageId !== proposal.messageId);
                render();
            }), accept));
        }
        return rows;
    }

    function draftPanel() {
        const d = district.draft;
        const submit = btn(reviewing ? "Review open" : "Review blueprint", () => review(null), "primary");
        submit.disabled = !canBuild() || reviewing;
        const options = node("select");
        for (const [value, name] of [["", "Whole repository"], ...areas().map(a => [a.id, codeName(a.id)])]) {
            const option = node("option", name);
            option.value = value;
            options.append(option);
        }
        if (d.area && !areas().some(byID(d.area))) {
            const old = node("option", d.area + " (no longer on map)");
            old.value = d.area;
            options.append(old);
            submit.disabled = true;
        }
        options.value = d.area;
        options.addEventListener("change", () => { d.area = options.value; render(); });
        const label = node("label", "Target", "field");
        label.append(options);
        const rows = [group("inline spread", sub(project().name), canBuild() && btn("Move blueprint", choosePlot, "link", "focus")),
            field("Feature or module", d, "title", 100, 0, "Offline search"), label,
            field("Objective", d, "goal", 12000, 4), field("Acceptance checks", d, "checks", 8000, 3)];
        const library = section("Context briefs");
        if (district.libraryError) library.append(warn("Library unavailable."), btn("Reload", () => load("library"), "link"));
        for (const b of briefs()) {
            library.append(toggle(b.title, d.refs.get(b.id) === b.revision, checked => {
                if (checked) d.refs.set(b.id, b.revision);
                else d.refs.delete(b.id);
                render(true);
            }, b.source));
        }
        const missing = [...d.refs].filter(([id, rev]) => !briefs().some(b => id === b.id && rev === b.revision));
        if (missing.length) {
            library.append(warn("A selected brief changed or is missing."), btn("Remove outdated selections", () => {
                for (const [id] of missing) d.refs.delete(id);
                render();
            }));
            submit.disabled = true;
        }
        library.append(btn("Open library", () => show("library", "", true), "link", "library"));
        rows.push(library);
        if (!canBuild()) rows.push(warn("This project can’t start work right now."));
        rows.push(group("inline", btn("Discard…", () => show("discard", "", true), "danger"), submit));
        return rows;
    }

    async function review(brief) {
        if (reviewing || !canBuild()) return;
        const d = district, draft = d.draft;
        const title = brief ? ("Review " + brief.title).slice(0, 100) : draft.title.trim();
        const refs = brief ? [[brief.id, brief.revision]] : [...draft.refs];
        if (!brief && (!title || !draft.goal.trim() || !draft.checks.trim())) {
            toast("Add a title, objective and acceptance checks.");
            return;
        }
        if (!brief && draft.area && !areas().some(byID(draft.area))) {
            toast("Choose an area on the current map.");
            return;
        }
        if (refs.some(([id, revision]) => !briefs().some(b => b.id === id && b.revision === revision))) {
            toast("Select the current versions of the briefs.");
            return;
        }
        const fields = { title, proposal: !!brief, briefs: refs.map(([id, revision]) => ({ id, revision })),
            goal: brief ? "" : draft.goal, checks: brief ? "" : draft.checks, area: brief ? "" : draft.area };
        reviewing = true;
        render(true);
        try {
            const result = await request("review", fields);
            if (result.cancelled || district !== d) return;
            if (result.pending) {
                if (!brief) d.draft = emptyDraft();
                show("overview");
                toast("Check the saved " + result.kind + " request in the main window.");
                return;
            }
            if (!result.id || !["session", "team"].includes(result.kind)) { toast("Check the host for the request."); return; }
            if (brief) {
                show("proposals", result.id);
                toast("Review requested. Check replies when the agent reports back.");
            } else {
                d.sites.set(result.kind + "/" + result.id, { id: result.id, name: title, kind: result.kind, plot: draft.plot });
                d.draft = emptyDraft();
                if (result.kind === "team" && data.teams.some(byID(result.id))) inspectTeam(result.id);
                else if (result.kind === "session" && findAgent(result.id)) inspectAgent(result.id);
                else show("overview");
                world.focus(result.kind + "/" + result.id);
                toast("The host accepted the blueprint.");
            }
        } catch (e) { if (district === d) toast(e.message || String(e)); }
        finally { reviewing = false; render(true); }
    }

    function searchPanel() {
        const q = $("search").value.toLowerCase().trim();
        const matches = text => text.toLowerCase().includes(q);
        const rows = [];
        const add = (label, items, renderRow) => {
            if (items.length) rows.push(section(label, list(items, "", renderRow)));
        };
        add("Projects", data.projects.filter(p => matches(p.name) || matches(p.id)), p => projectRow(p));
        add("Agents", data.agents.filter(a => matches([a.title, a.model, a.role].join(" "))), agentRow);
        add("Teams", data.teams.filter(t => matches(t.title)), teamRow);
        add("Code areas", areas().filter(a => matches(a.id)), a => row(a.id, "", () => inspectArea(a.id), "file"));
        return rows.length ? rows : [sub("No matches.")];
    }

    function panelContent(page) {
        const { kind, id } = page;
        const missing = ["Selection unavailable", sub("This item is no longer in the current project.")];
        switch (kind) {
        case "search": return ["Search", ...searchPanel()];
        case "directory": return ["All projects", data.connected && btn("Refresh projects", () => send("refresh"), "link", "refresh"),
            list(data.projects, "No projects available.", p => projectRow(p))];
        case "choose": return [id === "build" ? "Build in a project" : "Choose a library", list(data.projects, "No projects available.", p => projectRow(p, id))];
        case "overview": return [project().name, ...projectPanel(project())];
        case "area": return [codeName(id), ...areaPanel(id)];
        case "file": return [page.file.path, ...filePanel(page.file)];
        case "layers": return ["Map layers",
            toggle("Place names", layers.names, value => { layers.names = value; redraw(); }),
            toggle("Agent figures", layers.people, value => { layers.people = value; redraw(); }),
            district?.map?.links?.length && toggle("Code connections", layers.links, value => { layers.links = value; redraw(); }, "Select a building to isolate its links."),
            section("On the map", sub("Green numbers show working agents. Amber marks requests or holds. A blue diamond marks work ready to inspect.")),
            toggle("Pause animation", layers.paused, value => { layers.paused = value; redraw(); }),
            projectID && sub(mapStatus()),
            section("Navigation", sub("Drag to pan. Scroll to zoom. Press 0 to fit the map."), sub("B builds a blueprint. A lists agents. L opens the library."))];
        case "agents": {
            const recent = data.recent.filter(here);
            return ["Agents", list(agents(), "No current agents.", agentRow),
                recent.length && section("Recent sessions", list(recent, "", agentRow))];
        }
        case "attention": return ["Needs your input", list(needs(), data.sessionsFresh && (!data.teamsEnabled || data.teamsFresh) ?
            "No requests in this view." : "Waiting for the latest requests.", a => a.role !== undefined ? agentRow(a) : teamRow(a))];
        case "agent": {
            const a = findAgent(id);
            return a && here(a) ? [nameOf(a), ...agentPanel(a)] : missing;
        }
        case "team": {
            const t = data.teams.find(byID(id));
            return t && here(t) ? [nameOf(t), ...teamPanel(t)] : missing;
        }
        case "draft": return ["Blueprint", ...draftPanel()];
        case "discard": return ["Discard blueprint?", sub("This removes the draft from this window. It won’t stop existing work."),
            group("inline", btn("Keep draft", back), btn("Discard", () => { district.draft = emptyDraft(); close(); }, "danger"))];
        case "library": return ["Context library", ...libraryPanel()];
        case "brief": {
            const b = briefs().find(byID(id));
            return [b?.title || "Brief", ...briefPanel(b)];
        }
        case "edit": return [id ? "Edit brief" : "New brief", ...editorPanel()];
        case "proposals": return ["Brief proposals", ...proposalPanel(id)];
        case "remove": {
            const b = briefs().find(byID(id));
            if (!b) return missing;
            const revision = district.library.revision;
            return ["Remove brief?", node("p", b.title), sub("Requests already sent will keep their copy."),
                group("inline", btn("Keep brief", back), btn("Remove", () => change({ operation: "remove", id, revision }), "danger"))];
        }
        default: return missing;
        }
    }

    function redraw() { world.setScene(makeScene()); }

    function render(refresh = false) {
        const page = current();
        document.body.inert = reviewing || !!district?.saving;
        const empty = !data.projects.length;
        const projectName = project()?.name || "";
        $("host").textContent = data.host || "All projects";
        $("host").title = (data.host || "All projects") + " / " + count(data.projects.length, "project");
        $("project").textContent = projectName;
        $("current").hidden = !projectID;
        const pages = Math.ceil(ordered.length / pageSize);
        $("pages").hidden = !!projectID || pages < 2;
        $("page-number").textContent = (mapPage + 1) + " of " + pages;
        $("prev-map").disabled = mapPage === 0;
        $("next-map").disabled = mapPage + 1 >= pages;
        $("panel").hidden = !page;
        if (!page) {
            $("heading").textContent = "";
            $("details").replaceChildren();
        }
        const waiting = needs().length;
        $("attention").dataset.waiting = waiting ? "yes" : "no";
        $("request-count").textContent = waiting ? count(waiting, "request") : "Requests";
        for (const id of ["directory", "attention", "build", "layers", "agents", "library"]) {
            const active = id === "build" ? placing || page?.kind === "draft" : id === page?.kind;
            $(id).setAttribute("aria-pressed", String(active));
        }
        for (const id of ["mini", "zoom", "tools"]) $(id).hidden = empty;
        $("build").disabled = !canBuild();
        $("library").disabled = !data.owner || !data.connected;
        $("empty").hidden = !empty;
        if (empty) {
            $("empty").replaceChildren(node("h2", data.connected ? "No visible projects" : "Connect to a server"),
                node("p", data.connected ? "The connected host has no projects to display." : "City uses the projects available to your desktop connection."));
            if (!data.connected) $("empty").append(btn("Open connection", () => send("connect"), "primary"));
        }
        const stale = [];
        if (!data.connected) stale.push("Offline. Showing the last known city.");
        else {
            if (!data.sessionsFresh) stale.push("Waiting for session updates.");
            if (data.projectsStale) stale.push("The project list may be outdated.");
            if (data.teamsEnabled && !data.teamsFresh) stale.push("Waiting for team updates.");
            if (data.partial) stale.push("Showing a limited selection of host records.");
            if (data.pending) stale.push("Unconfirmed " + data.pending + " request.");
        }
        $("notice").hidden = empty || !stale.length;
        $("notice").textContent = stale.join(" ");
        if (!data.connected) $("notice").append(btn("Reconnect", () => send("connect")));
        else if (data.pending) $("notice").append(btn("Review request", () => send("pending", data.pending)));
        $("hint").hidden = !placing;
        if (placing) $("hint").replaceChildren(node("span", "Choose an empty plot."), btn("Use nearest", () => {
            const free = world.scene.plots.find(p => p.free);
            if (free) place(free);
        }), btn("Cancel", back));
        if (page) {
            const root = $("details");
            const focus = document.activeElement;
            if (refresh && !document.body.inert && ["draft", "edit"].includes(page.kind) && root.contains(focus) && focus.matches("input:not([type=checkbox]),textarea")) {
                redraw();
                return;
            }
            const [heading, ...children] = panelContent(page);
            $("heading").textContent = heading;
            $("back").hidden = stack.length < 2;
            const top = root.scrollTop;
            const inputs = "input,textarea,select,button";
            const index = refresh ? [...root.querySelectorAll(inputs)].indexOf(focus) : -1;
            const start = focus?.selectionStart;
            const end = focus?.selectionEnd;
            root.replaceChildren(...children.filter(Boolean));
            root.scrollTop = refresh ? top : 0;
            if (index >= 0) {
                const next = root.querySelectorAll(inputs)[index];
                if (next?.tagName === focus.tagName && (next.type !== "button" || next.textContent === focus.textContent)) {
                    next.focus({ preventScroll: true });
                    if (typeof start === "number" && next.setSelectionRange && next.type !== "checkbox") next.setSelectionRange(start, end);
                }
            }
        }
        redraw();
    }

    function receive(snapshot) {
        const wasConnected = data.connected;
        const wasOwner = data.owner;
        const wasFresh = data.sessionsFresh;
        const previous = new Map(data.projects.map(p => [p.id, p.version]));
        data = { recent: [], ...snapshot };
        ordered = data.projects.slice().sort((a, b) => a.id.localeCompare(b.id));
        mapPage = Math.max(0, Math.min(mapPage, Math.ceil(ordered.length / pageSize) - 1));
        const known = new Set(data.projects.filter(p => p.version === previous.get(p.id)).map(p => p.id));
        for (const [key, d] of districts) {
            if (!known.has(key)) { districts.delete(key); continue; }
            if (!data.owner || !data.connected) {
                d.library = null;
                d.suggestions = null;
                d.saving = null;
                d.pending.delete("library");
                d.pending.delete("proposals");
                if (!data.owner) { d.edit = null; d.draft = emptyDraft(); }
            }
            if (!data.connected || !data.sessionsFresh) {
                d.pending.delete("context");
                d.pending.delete("proposals");
                d.touched = null;
                d.suggestions = null;
            }
            if (!data.connected) d.pending.clear();
        }
        if (projectID && !known.has(projectID)) { $("toast").hidden = true; leave(); return; }
        if (!data.connected || !data.owner) {
            placing = false;
            stack = stack.filter(p => !["choose", "draft", "library", "edit", "brief", "remove", "proposals", "discard"].includes(p.kind));
            $("toast").hidden = true;
        }
        if (!canBuild()) placing = false;
        render(true);
        if (district && data.connected) {
            if (!wasConnected) load("map");
            if (data.owner && (!wasConnected || !wasOwner)) load("library");
            if (data.sessionsFresh && !wasFresh) {
                const page = current();
                const a = page?.kind === "agent" && findAgent(page.id);
                if (a?.sessionId) load("context", a.sessionId);
                if (page?.kind === "proposals") load("proposals", page.id);
            }
        }
    }

    $("details").addEventListener("focusout", event => {
        if (!event.target.matches("input:not([type=checkbox]),textarea")) return;
        requestAnimationFrame(() => {
            if (!["draft", "edit"].includes(current()?.kind)) return;
            if (!$("details").contains(document.activeElement)) render(true);
        });
    });

    for (const id of ["build", "agents", "library", "layers", "attention", "directory"]) $(id).onclick = () => tool(id);
    $("city").onclick = () => projectID ? leave() : world.fit();
    $("prev-map").onclick = () => { mapPage--; close(); };
    $("next-map").onclick = () => { mapPage++; close(); };
    $("project").onclick = () => show("overview");
    $("close").onclick = close;
    $("back").onclick = back;
    $("in").onclick = () => world.zoom(1.3);
    $("out").onclick = () => world.zoom(1 / 1.3);
    $("fit").onclick = () => world.fit();
    $("search").oninput = () => $("search").value ? show("search") : close();
    document.addEventListener("keydown", event => {
        if (document.body.inert || event.isComposing || event.altKey || event.metaKey || event.ctrlKey) return;
        if (event.key === "Escape") {
            if (current() || placing) back();
            else if (projectID) leave();
            return;
        }
        if (event.target.matches("input,textarea,select")) return;
        const key = event.key.toLowerCase();
        if (key === "/") { event.preventDefault(); $("search").focus(); }
        if (key === "0") world.fit();
        const name = { a: "agents", b: "build", l: "library", m: "layers" }[key];
        if (name && !$(name).disabled) tool(name);
    });
    setInterval(() => {
        if (document.hidden || !projectID || !data.connected) return;
        const page = current();
        const a = page?.kind === "agent" && findAgent(page.id);
        if (a?.sessionId && data.sessionsFresh) load("context", a.sessionId);
    }, 10000);
    setInterval(() => {
        if (!document.hidden && projectID && data.connected) load("map");
    }, 60000);
    window.City = { receive };
})();
