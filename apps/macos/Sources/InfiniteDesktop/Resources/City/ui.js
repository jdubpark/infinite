(() => {
    "use strict";
    const $ = id => document.getElementById(id);
    const { hash } = CityLandscape;
    const byID = id => item => item.id === id;
    const nameOf = item => item?.title || item?.name || item?.role || "Untitled";
    const count = (n, noun) => n + " " + noun + (n === 1 ? "" : "s");
    const date = value => {
        const at = new Date(value);
        if (Number.isNaN(at.getTime())) return "";
        return at.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    };
    const node = (tag, text = "", cls = "") => {
        const el = document.createElement(tag);
        if (cls) el.className = cls;
        if (text) el.textContent = text;
        return el;
    };
    const group = (cls, ...children) => {
        const el = node("div", "", cls);
        el.append(...children.filter(Boolean));
        return el;
    };
    function icon(id) {
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        const use = document.createElementNS(svg.namespaceURI, "use");
        use.setAttribute("href", "#i-" + id);
        svg.setAttribute("aria-hidden", "true");
        svg.append(use);
        return svg;
    }
    const sub = text => node("p", text, "sub");
    const warn = text => node("p", text, "warning");
    function btn(label, act, cls = "", glyph = "") {
        const b = node("button", label, cls);
        if (glyph) b.prepend(icon(glyph));
        b.addEventListener("click", act);
        return b;
    }
    function thumbnail(kind, id, state) {
        const canvas = node("canvas");
        canvas.width = canvas.height = 160;
        const c = canvas.getContext("2d");
        const seed = hash(id);
        if (kind === "person") {
            c.translate(80, 147);
            c.scale(5.2, 5.2);
            CityArt.person(c, seed, state === "Working" ? "work" : "idle", 0);
        } else {
            c.translate(80, 112);
            CityArt.building(c, kind, seed % 12);
        }
        canvas.setAttribute("aria-hidden", "true");
        return canvas;
    }

    function row(title, detail, act, mark, alert = false) {
        const b = btn("", act, alert ? "row attention" : "row");
        const label = group("title", node("span", title), detail && node("small", detail));
        if (mark) b.append(typeof mark === "string" ? icon(mark) : mark);
        const arrow = icon("next");
        arrow.setAttribute("class", "chev");
        b.append(label, arrow);
        b.title = title;
        return b;
    }
    function section(title, ...children) {
        const el = node("section");
        if (title) el.append(node("h2", title));
        el.append(...children.filter(Boolean));
        return el;
    }
    function toggle(title, enabled, change, detail = "") {
        const el = node("label", "", "check");
        const input = node("input");
        input.type = "checkbox";
        input.checked = enabled;
        input.addEventListener("change", () => change(input.checked));
        const text = node("span", title);
        if (detail) text.append(node("small", detail));
        el.append(input, text);
        return el;
    }
    function field(label, draft, key, max, rows = 0, example = "") {
        const el = node("label", label, "field");
        const input = node(rows ? "textarea" : "input");
        if (rows) input.rows = rows;
        input.maxLength = max;
        input.placeholder = example;
        input.value = draft[key] || "";
        input.addEventListener("input", () => { draft[key] = input.value; });
        el.append(input);
        return el;
    }

    let toastTimer;
    function toast(text) {
        clearTimeout(toastTimer);
        $("toast").hidden = false;
        $("toast").textContent = text;
        toastTimer = setTimeout(() => { $("toast").hidden = true; }, 5500);
    }

    window.CityUI = { $, byID, nameOf, count, date, node, group, icon, sub, warn, btn, thumbnail, row, section, toggle, field, toast };
})();
