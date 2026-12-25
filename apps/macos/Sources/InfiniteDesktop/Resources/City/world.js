(() => {
    "use strict";
    const { xy, hash, step, land, water, sand, streets, park, roadside, tile, marina, ferry, shape, dot } = CityLandscape;
    const clamp = (n, a, b) => Math.max(a, Math.min(n, b));
    const tileKey = (u, v) => u + "," + v;
    const lot = (u, v) => ({ u, v, slot: tileKey(u, v) });

    function* squares() {
        yield lot(0, 0);
        for (let r = 1; ; r++) {
            const ring = [];
            for (let i = -r; i < r; i++) ring.push(lot(-r, i), lot(i, r), lot(r, -i), lot(-i, -r));
            ring.sort((a, b) => (a.u ** 2 + a.v ** 2) - (b.u ** 2 + b.v ** 2) || a.u + a.v - b.u - b.v);
            yield* ring;
        }
    }

    class Plan {
        positions = new Map();

        arrange(plots, vacant) {
            const used = new Set();
            const next = new Map();
            const reserve = (p, cell) => {
                if (!cell || used.has(cell.slot)) return;
                used.add(cell.slot);
                next.set(p.key, cell);
            };
            for (const p of plots) reserve(p, p.preferred);
            for (const p of plots) if (!next.has(p.key)) reserve(p, this.positions.get(p.key));
            const cells = squares();
            const nextLot = () => {
                let cell;
                do { cell = cells.next().value; } while (used.has(cell.slot));
                return cell;
            };
            for (const p of plots) if (!next.has(p.key)) reserve(p, nextLot());
            this.positions = next;
            const blocks = plots.map(p => ({ ...p, ...next.get(p.key) }));
            for (let i = 0; i < vacant; i++) {
                const cell = nextLot();
                used.add(cell.slot);
                blocks.push({ ...cell, key: "plot/" + cell.slot, name: "Empty plot", kind: "plan", free: true });
            }
            return blocks;
        }
    }

    function pin(c, x, y, text, fill, color, size = 12, maxWidth = 158) {
        c.font = "600 " + size + "px -apple-system, BlinkMacSystemFont, 'Helvetica Neue', Arial, sans-serif";
        const short = text.length > 32 ? text.slice(0, 31) + "…" : text;
        let label = short;
        while (label.length > 2 && c.measureText(label).width > maxWidth - 16) {
            label = label.slice(0, -2) + "…";
        }
        const w = Math.ceil(c.measureText(label).width) + 16;
        const h = size + 10;
        c.fillStyle = fill;
        c.beginPath();
        c.roundRect(Math.round(x - w / 2), Math.round(y - h / 2), w, h, 6);
        c.fill();
        c.fillStyle = color;
        c.textAlign = "center";
        c.textBaseline = "middle";
        c.fillText(label, Math.round(x), Math.round(y) + 1);
        return [x - w / 2, y - h / 2, w, h];
    }

    class World {
        constructor(canvas, mini, pick, onZoom) {
            this.canvas = canvas;
            this.mini = mini;
            this.pick = pick;
            this.onZoom = onZoom;
            this.ctx = canvas.getContext("2d", { alpha: false });
            this.plate = document.createElement("canvas");
            this.base = this.plate.getContext("2d", { alpha: false });
            this.cameras = new Map();
            this.scene = null;
            this.dirty = true;
            this.reduce = matchMedia("(prefers-reduced-motion: reduce)");
            this.reduce.addEventListener("change", () => this.redraw());
            document.addEventListener("visibilitychange", () => this.redraw());
            this.raf = 0;
            this.last = 0;
            this.elapsed = 0;
            this.hits = [];
            this.labels = [];
            this.sprites = new Map();
            this.observeInput();
            this.observer = new ResizeObserver(() => this.resize());
            this.observer.observe(canvas);
            this.resize();
        }

        resize() {
            this.w = this.canvas.clientWidth;
            this.h = this.canvas.clientHeight;
            this.ratio = Math.min(2, devicePixelRatio || 1);
            if (!this.w || !this.h) return;
            for (const c of [this.canvas, this.plate]) {
                c.width = Math.round(this.w * this.ratio);
                c.height = Math.round(this.h * this.ratio);
            }
            if (this.camera?.auto) this.fit();
            else this.redraw(true);
        }

        setScene(scene) {
            const changed = scene.id !== this.scene?.id;
            const geometry = scene.plots.map(p => [p.key, p.slot, p.kind, p.seed, p.free, p.alert]);
            const stamp = JSON.stringify(geometry);
            const rebuild = changed || stamp !== this.stamp;
            this.stamp = stamp;
            this.scene = scene;
            this.plots = new Map(scene.plots.map(p => [p.key, p]));
            if (this.hover) this.hover = this.plots.get(this.hover.key) || scene.agents.find(a => a.key === this.hover.key);
            if (changed) {
                this.hover = null;
                this.drag = null;
                this.hits = [];
                this.labels = [];
                this.canvas.title = "";
                this.sprites.clear();
            }
            if (rebuild) {
                this.tiles = land(scene.plots);
                const uv = this.tiles.filter(t => t.plot);
                const bounds = uv.length ? uv : this.tiles;
                const xs = bounds.map(t => t.x);
                const ys = bounds.map(t => t.y);
                this.bounds = {
                    left: Math.min(...xs) - 115, right: Math.max(...xs) + 115,
                    top: Math.min(...ys) - 140, bottom: Math.max(...ys) + 78,
                };
            } else {
                for (const t of this.tiles) if (t.plot) t.plot = this.plots.get(t.plot.key);
            }
            if (changed) this.camera = this.cameras.get(scene.id);
            if (!this.camera || this.camera.auto && rebuild) this.fit();
            else {
                this.onZoom(this.camera.zoom);
                this.redraw(rebuild);
            }
        }

        fit() {
            if (!this.scene || !this.w || !this.h) return;
            const b = this.bounds;
            const zoom = clamp(Math.min((this.w - 60) / (b.right - b.left), (this.h - 148) / (b.bottom - b.top)), .105, 1.62);
            this.camera = { x: (b.left + b.right) / 2, y: (b.top + b.bottom) / 2, zoom, auto: true };
            this.cameras.set(this.scene.id, this.camera);
            this.onZoom(zoom);
            this.redraw(true);
        }

        zoom(factor, x = this.w / 2, y = this.h / 2) {
            if (!this.camera) return;
            const z = this.camera.zoom;
            const next = clamp(z * factor, .105, 3.1);
            this.camera.x += (x - this.w / 2) * (1 / z - 1 / next);
            this.camera.y += (y - this.h / 2) * (1 / z - 1 / next);
            this.camera.zoom = next;
            this.pan(0, 0);
            this.onZoom(next);
        }

        pan(dx, dy) {
            const a = this.camera;
            const b = this.bounds;
            if (!a) return;
            a.auto = false;
            a.x = clamp(a.x + dx / a.zoom, b.left, b.right);
            a.y = clamp(a.y + dy / a.zoom, b.top, b.bottom);
            this.redraw(true);
        }

        focus(key) {
            const p = this.plots?.get(key);
            if (!p || !this.camera) return;
            const [x, y] = xy(p.u, p.v);
            const a = this.camera;
            a.x = x;
            a.y = y - 22;
            a.zoom = clamp(a.zoom, 1.08, 2.2);
            this.pan(0, 0);
            this.onZoom(a.zoom);
        }

        screen(x, y) {
            const a = this.camera;
            return [(x - a.x) * a.zoom + this.w / 2, (y - a.y) * a.zoom + this.h / 2];
        }

        point(e) {
            const box = this.canvas.getBoundingClientRect();
            return [e.clientX - box.left, e.clientY - box.top];
        }

        hit(x, y) {
            for (const h of [...this.hits, ...this.labels]) {
                const [left, top, width, height] = h.rect;
                if (x >= left && x <= left + width && y >= top && y <= top + height) return h;
            }
            if (!this.visible) return null;
            for (let i = this.visible.length - 1; i >= 0; i--) {
                const t = this.visible[i], p = t.plot;
                if (!p) continue;
                const [cx, cy] = this.screen(t.x, t.y);
                const dx = Math.abs(x - cx) / this.camera.zoom, dy = (y - cy) / this.camera.zoom;
                const roof = ["site", "tower", "hall", "signal", "mill"].includes(p.kind) ? 99 : 70;
                if (dx + 2 * Math.abs(dy) <= 88 || !p.free && dy < 0 && dy > -roof && dx < Math.min(54, 20 + (roof + dy) * .75)) return p;
            }
            return null;
        }

        observeInput() {
            const canvas = this.canvas;
            canvas.addEventListener("wheel", e => {
                if (!this.camera) return;
                e.preventDefault();
                const scale = e.deltaMode === 1 ? 14 : 1;
                if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY) * .55 && !e.ctrlKey) this.pan(e.deltaX || e.deltaY, e.shiftKey ? 0 : e.deltaY);
                else this.zoom(Math.exp(-clamp(e.deltaY * scale * (e.ctrlKey ? .012 : .0025), -.45, .45)), ...this.point(e));
            }, { passive: false });
            canvas.addEventListener("pointerdown", e => {
                if (e.button !== 0 || !this.camera) return;
                canvas.focus({ preventScroll: true });
                const [x, y] = this.point(e);
                this.drag = { x, y, startX: x, startY: y, down: this.hit(x, y) };
                canvas.setPointerCapture(e.pointerId);
            });
            canvas.addEventListener("pointermove", e => {
                const [x, y] = this.point(e);
                if (this.drag) {
                    const d = this.drag;
                    if (!d.moved && Math.hypot(x - d.startX, y - d.startY) < 4) return;
                    d.moved = true;
                    this.pan(d.x - x, d.y - y);
                    d.x = x;
                    d.y = y;
                    canvas.style.cursor = "grabbing";
                    return;
                }
                const target = this.hit(x, y);
                if (target?.key === this.hover?.key) return;
                this.hover = target;
                canvas.title = target?.name || "";
                canvas.style.cursor = target ? (target.free ? "crosshair" : "pointer") : "grab";
                this.redraw();
            });
            canvas.addEventListener("pointerup", e => {
                const drag = this.drag;
                this.drag = null;
                canvas.style.cursor = "grab";
                if (drag && !drag.moved && drag.down) {
                    const target = this.plots.get(drag.down.key) || this.scene.agents.find(a => a.key === drag.down.key);
                    if (target) this.pick(target);
                }
                if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
            });
            canvas.addEventListener("pointercancel", () => { this.drag = null; });
            canvas.addEventListener("pointerleave", () => { this.hover = null; this.redraw(); });
            canvas.addEventListener("keydown", e => {
                if (e.altKey || e.metaKey || e.ctrlKey) return;
                const controls = {
                    ArrowLeft: () => this.pan(-65, 0), ArrowRight: () => this.pan(65, 0),
                    ArrowUp: () => this.pan(0, -65), ArrowDown: () => this.pan(0, 65),
                    "+": () => this.zoom(1.2), "=": () => this.zoom(1.2), "-": () => this.zoom(1 / 1.2),
                    "0": () => this.fit(),
                };
                if (Object.hasOwn(controls, e.key)) {
                    controls[e.key]();
                    e.preventDefault();
                }
            });
            this.mini.addEventListener("click", e => {
                if (!this.miniature || !this.camera) return;
                const { x, y, scale } = this.miniature;
                this.camera.x = (e.offsetX - x) / scale;
                this.camera.y = (e.offsetY - y) / scale;
                this.pan(0, 0);
            });
        }

        redraw(base = false) {
            this.dirty ||= base;
            if (this.raf || document.hidden || !this.camera) return;
            this.raf = requestAnimationFrame(t => this.frame(t));
        }

        frame(time) {
            this.raf = 0;
            if (document.hidden || !this.scene || !this.camera || !this.w || !this.h) return;
            const still = this.reduce.matches || this.scene.paused;
            const moving = !still && this.camera.zoom >= .45;
            if (this.dirty || time - this.last >= 46 || !moving) {
                if (moving && this.last) this.elapsed += Math.min(.12, (time - this.last) / 1000);
                this.last = time;
                if (this.dirty) this.drawPlate();
                const c = this.ctx;
                c.setTransform(1, 0, 0, 1, 0, 0);
                c.drawImage(this.plate, 0, 0);
                c.scale(this.ratio, this.ratio);
                this.drawOverlay(c, this.elapsed);
            }
            if (moving) this.redraw();
        }

        drawPlate() {
            this.dirty = false;
            const c = this.base, a = this.camera;
            const scale = a.zoom * this.ratio;
            c.setTransform(scale, 0, 0, scale, this.plate.width / 2 - a.x * scale, this.plate.height / 2 - a.y * scale);
            const width = this.w / a.zoom + 6, height = this.h / a.zoom + 6;
            const rect = { left: a.x - width / 2, top: a.y - height / 2, width, height };
            this.visible = this.tiles.filter(t => Math.abs(t.x - a.x) < width / 2 + 160 && Math.abs(t.y - a.y) < height / 2 + 145);
            water(c, rect);
            sand(c, this.visible);
            streets(c, this.visible);
            for (const t of this.visible) {
                if (!t.plot) {
                    if (t.seed % 3 === 0 && t.shore.some(([u]) => u === 1)) marina(c, t, 0);
                    else if (t.seed % 5 === 1 && t.shore.some(([, v]) => v === 1)) marina(c, t, 1);
                    if (a.zoom >= .34) park(c, t);
                    continue;
                }
                const p = t.plot;
                if (p.free) {
                    tile(c, t.x, t.y, 72, "#b7d591");
                    c.save();
                    c.setLineDash([5, 4]);
                    shape(c, [[t.x, t.y - 32], [t.x + 64, t.y], [t.x, t.y + 32], [t.x - 64, t.y], [t.x, t.y - 32]], null, "#488878", 1.5);
                    c.restore();
                    dot(c, t.x, t.y, 12, 12, "#336c60");
                    shape(c, [[t.x - 6, t.y], [t.x + 6, t.y]], null, "#fffeda", 2);
                    shape(c, [[t.x, t.y - 6], [t.x, t.y + 6]], null, "#fffeda", 2);
                } else {
                    this.drawBuilding(c, t);
                    if (a.zoom >= .45) roadside(c, t);
                }
            }
            this.drawMini();
        }

        drawBuilding(c, t) {
            const p = t.plot;
            const seed = p.seed ?? hash(p.key);
            const scale = this.camera.zoom <= .56 ? 1 : Math.min(3, Math.ceil(this.ratio * this.camera.zoom));
            const key = p.kind + ":" + (seed % 12) + ":" + scale;
            let sprite = this.sprites.get(key);
            if (!sprite) {
                sprite = document.createElement("canvas");
                sprite.width = 172 * scale;
                sprite.height = 168 * scale;
                const g = sprite.getContext("2d");
                g.scale(scale, scale);
                g.translate(86, 122);
                CityArt.building(g, p.kind, seed % 12);
                if (this.sprites.size >= 64) this.sprites.delete(this.sprites.keys().next().value);
                this.sprites.set(key, sprite);
            }
            c.drawImage(sprite, t.x - 86, t.y - 122, 172, 168);
        }

        drawMini() {
            const m = this.mini;
            const w = m.clientWidth, h = m.clientHeight;
            if (!w || !h) return;
            m.width = w * this.ratio;
            m.height = h * this.ratio;
            const c = m.getContext("2d");
            c.scale(this.ratio, this.ratio);
            const b = this.bounds;
            const scale = Math.min((w - 8) / (b.right - b.left + 310), (h - 6) / (b.bottom - b.top + 114));
            const x = w / 2 - (b.right + b.left) * scale / 2, y = h / 2 - (b.top + b.bottom + 62) * scale / 2;
            this.miniature = { x, y, scale };
            c.fillStyle = "#387f8f";
            c.fillRect(0, 0, w, h);
            for (const t of this.tiles) {
                tile(c, x + t.x * scale, y + t.y * scale, step * scale + 1, t.plot ? "#d9d8ae" : "#84bd80");
                if (t.plot && !t.plot.free) tile(c, x + t.x * scale, y + t.y * scale, step * scale * .7, t.plot.alert ? "#e45d33" : "#4e7672");
            }
            const rw = this.w / this.camera.zoom * scale, rh = this.h / this.camera.zoom * scale;
            c.strokeStyle = "#fffcee";
            c.lineWidth = 1.6;
            c.strokeRect(x + this.camera.x * scale - rw / 2, y + this.camera.y * scale - rh / 2, rw, rh);
        }

        drawOverlay(c, seconds) {
            const z = this.camera.zoom;
            this.hits = [];
            this.labels = [];
            const b = this.bounds;
            const length = b.right - b.left + 650;
            const fx = b.left - 325 + ((length * .36 + seconds * 9) % length);
            const [sx, sy] = this.screen(fx, b.bottom + 124);
            c.save();
            c.translate(sx, sy);
            c.scale(z, z);
            ferry(c, 0, 0, 1);
            c.restore();
            const focus = this.hover?.key || this.scene.selected;
            const highlight = this.hover?.target || this.scene.selected;
            const priorities = [];
            const hoverKey = this.hover?.key;
            for (const t of this.visible) {
                const p = t.plot;
                if (!p) continue;
                const [x, y] = this.screen(t.x, t.y);
                const hot = p.key === focus || p.key === highlight || p.key === hoverKey;
                if (p.kind === "site" && z > .4) {
                    c.save();
                    c.translate(x, y);
                    c.scale(z, z);
                    CityArt.hoist(c, hash(p.key) % 12, seconds);
                    c.restore();
                }
                if (hot || p.mark || p.free && this.scene.placing) {
                    const color = hot ? "#fff5b1" : p.mark ? "#126985" : "#fef6d2";
                    const points = [[0, -41], [82, 0], [0, 41], [-82, 0], [0, -41]].map(([dx, dy]) => [x + dx * z, y + dy * z]);
                    shape(c, points.slice(1, 4), null, "#256260", 5);
                    shape(c, points.slice(1, 4), null, color, 3);
                    if (p.free && hot) {
                        c.save();
                        c.translate(x, y);
                        c.scale(z, z);
                        CityArt.building(c, "plan", t.seed);
                        c.restore();
                    }
                }
                if (p.alert || p.busy || p.review) {
                    const px = x + 42 * z, py = y - 41 * z;
                    const radius = p.busy >= 100 && !p.alert ? 13 : p.busy >= 10 && !p.alert ? 10 : 8;
                    dot(c, px, py, radius + 1.5, 9.5, "#15383c");
                    dot(c, px, py, radius, 8, p.alert ? "#ffb55d" : p.review ? "#bcf0f9" : "#c2ec92");
                    c.fillStyle = "#183139";
                    c.textAlign = "center";
                    c.textBaseline = "alphabetic";
                    c.font = "bold 11px -apple-system, Arial, sans-serif";
                    if (p.review && !p.alert) {
                        shape(c, [[px - 4, py], [px, py - 4], [px + 4, py], [px, py + 4]], "#264453");
                    } else c.fillText(p.alert ? "!" : String(p.busy), px, py + 3.8);
                }
                const samePerson = p.site?.kind === "session" && this.scene.person === "agent/" + p.site.id && !hot;
                if (!samePerson && (hot || p.alert || p.review || this.scene.showNames && !p.free && z > .38 || p.free && this.scene.placing)) {
                    priorities.push({ p, x, y, hot, rank: hot ? 5 : p.alert ? 4 : p.primary ? 3 : p.free ? 2 : 1 });
                }
            }
            if (this.scene.links.length) this.drawLinks(c);
            this.drawAgents(c, seconds);
            priorities.sort((a, b) => b.rank - a.rank || b.y - a.y);
            for (const { p, x, y, hot } of priorities) {
                const label = p.free && !hot ? "Build here" : p.name;
                const max = hot ? 232 : Math.max(76, Math.min(146, z * 122));
                const width = max;
                const cy = y + z * 32 + 9;
                if (cy < 0 || cy > this.h || x < 10 || x > this.w - 10) continue;
                const offsetX = clamp(x, width / 2 + 5, this.w - width / 2 - 5);
                if (this.labels.some(({ rect: r }) => Math.abs(cy - r[1] - r[3] / 2) < 25 && offsetX - width / 2 < r[0] + r[2] + 5 && offsetX + width / 2 > r[0] - 5)) continue;
                const rect = pin(c, offsetX, cy, label, hot ? "#ffcc74" : "#172935eb", hot ? "#192b31" : "#f7f4e6", hot ? 13 : 12, max);
                this.labels.push({ ...p, rect });
            }
        }

        drawLinks(c) {
            const focus = this.scene.selected;
            const points = new Map();
            for (const p of this.plots.values()) {
                const [x, y] = xy(p.u, p.v);
                points.set(p.key, this.screen(x, y - 36));
            }
            c.save();
            for (const link of this.scene.links) {
                const a = points.get(link.source), b = points.get(link.target);
                if (!a || !b) continue;
                const hot = focus === link.source || focus === link.target;
                if (focus && focus.startsWith("area/") && !hot) continue;
                c.beginPath();
                c.moveTo(...a);
                c.quadraticCurveTo((a[0] + b[0]) / 2, Math.min(a[1], b[1]) - 54, ...b);
                c.lineWidth = hot ? 3 : 1.6;
                c.strokeStyle = hot ? "#ffca54" : "#205576b0";
                c.stroke();
                dot(c, ...a, 3, 3, "#fff8d8");
                dot(c, ...b, 3, 3, "#fff8d8");
            }
            c.restore();
        }

        drawAgents(c, seconds) {
            const z = this.camera.zoom;
            if (z < .32) return;
            const slots = new Map();
            const pins = [];
            for (const agent of this.scene.agents) {
                const p = this.plots.get(agent.target);
                if (!p) continue;
                const n = slots.get(p.key) || 0;
                slots.set(p.key, n + 1);
                if (n > 5) continue;
                const [px, py] = xy(p.u, p.v);
                const seed = hash(agent.key);
                const active = agent.active && agent.state === "Working";
                const walk = active && seconds && n < 2 && seed % 3 !== 0;
                const phase = seconds ? seconds + seed % 31 : 0;
                const offset = walk ? Math.sin(phase * .62) * 23 : 0;
                const row = 10 + Math.floor(n / 2) * 16 + offset;
                const side = n % 2 ? -1 : 1;
                const [x, y] = this.screen(px + side * (48 - row), py + (45 + row) / 2);
                const size = clamp(z * 1.18, .78, 2.7);
                if (x < -30 || x > this.w + 30 || y < -10 || y > this.h + 80) continue;
                const selected = this.hover?.key === agent.key || this.scene.person === agent.key;
                c.save();
                c.translate(x, y);
                c.scale(size, size);
                if (selected) dot(c, 0, 0, 10, 4.2, "#fff29f");
                const pose = agent.needsInput ? "ask" : walk ? "walk" : active ? "work" : "idle";
                CityArt.person(c, seed, pose, phase);
                c.restore();
                if (selected || agent.needsInput && !p.alert) pins.push({ x, y, size, agent, selected });
                this.hits.unshift({ ...agent, rect: [x - 10 * size, y - 28 * size, 20 * size, 30 * size] });
            }
            for (const { x, y, size, agent, selected } of pins.sort((a, b) => Number(b.selected) - Number(a.selected))) {
                const width = selected ? 185 : 26;
                const px = clamp(x, width / 2 + 3, this.w - width / 2 - 3);
                const py = clamp(y - 28 * size - 13, 12, this.h - 12);
                if (this.labels.some(({ rect: r }) => Math.abs(py - r[1] - r[3] / 2) < 25 && px - width / 2 < r[0] + r[2] + 5 && px + width / 2 > r[0] - 5)) continue;
                const rect = pin(c, px, py, selected ? agent.name : "!", "#ffcf72", "#162c34", 12, width);
                this.labels.push({ ...agent, rect });
            }
        }
    }
    window.CityWorld = { World, Plan };
})();
