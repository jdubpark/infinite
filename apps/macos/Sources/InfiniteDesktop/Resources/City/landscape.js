(() => {
    "use strict";

    const step = 98;
    const xy = (u, v) => [(u - v) * step, (u + v) * step * 0.5];
    const cellKey = (u, v) => u + "," + v;
    function hash(value) {
        let n = 2166136261;
        for (const c of String(value)) n = Math.imul(n ^ c.charCodeAt(0), 16777619);
        n ^= n >>> 16;
        n = Math.imul(n, 0x7feb352d);
        n ^= n >>> 15;
        return n >>> 0;
    }

    function land(plots) {
        const tiles = new Map();
        const add = (u, v) => {
            const key = cellKey(u, v);
            if (tiles.has(key)) return tiles.get(key);
            const [x, y] = xy(u, v);
            const entry = { u, v, key, x, y, seed: hash(key) };
            tiles.set(key, entry);
            return entry;
        };
        for (const plot of plots) {
            const t = add(plot.u, plot.v);
            t.plot = plot;
            for (let i = -1; i <= 1; i++) {
                for (let j = -1; j <= 1; j++) {
                    if (!i || !j || hash(cellKey(plot.u + i, plot.v + j)) % 4 !== 0) add(plot.u + i, plot.v + j);
                }
            }
        }
        if (!plots.length) add(0, 0);
        const cells = [...tiles.values()].sort((a, b) => a.y - b.y || a.x - b.x);
        for (const t of cells) {
            t.shore = [];
            t.roads = [];
            for (const [i, j] of [[1, 0], [0, 1], [-1, 0], [0, -1]]) {
                const neighbor = tiles.get(cellKey(t.u + i, t.v + j));
                if (!neighbor) t.shore.push([i, j]);
                else if (t.plot || neighbor.plot) t.roads.push([i, j]);
            }
        }
        return cells;
    }

    function shape(c, points, fill, edge, weight = 1) {
        c.beginPath();
        for (const [x, y] of points) c.lineTo(x, y);
        if (fill) {
            c.closePath();
            c.fillStyle = fill;
            c.fill();
        }
        if (edge) {
            c.strokeStyle = edge;
            c.lineWidth = weight;
            c.stroke();
        }
    }

    function dot(c, x, y, w, h, color) {
        c.fillStyle = color;
        c.beginPath();
        c.ellipse(x, y, w, h, 0, 0, 2 * Math.PI);
        c.fill();
    }

    function tile(c, x, y, size, fill) {
        shape(c, [[x, y - size / 2], [x + size, y], [x, y + size / 2], [x - size, y]], fill);
    }

    function axes(c, t, i, j) {
        c.save();
        c.translate(t.x, t.y);
        c.transform(i - j, (i + j) / 2, -j - i, (i - j) / 2, 0, 0);
    }

    function water(c, rect) {
        c.fillStyle = "#66bcc2";
        c.fillRect(rect.left, rect.top, rect.width, rect.height);
        const top = Math.floor(rect.top / 42);
        const left = Math.floor(rect.left / 74);
        const right = Math.ceil((rect.left + rect.width) / 74);
        const bottom = Math.ceil((rect.top + rect.height) / 42);
        for (let y = top; y <= bottom; y++) {
            for (let x = left; x <= right; x++) {
                const n = hash(cellKey(x, y));
                const u = x * 74 + n % 61;
                const v = y * 42 + (n >>> 8) % 39;
                dot(c, u, v, 4 + (n >>> 18) % 9, 0.85, n % 5 === 1 ? "#a9e2db" : "#81ccd0");
                if (n % 3) dot(c, u + 11, v + 4, 4, .8, "#50abb9");
                if (n % 7 === 3) dot(c, u - 6, v + 3, 2.8, .9, "#c8e9db");
            }
        }
    }

    function sand(c, cells) {
        for (const [dy, width, color] of [[7, 132, "#80d1c7"], [6, 121, "#9fdcc6"], [6, 113, "#d4edce"], [6, 108, "#efd396"], [5, 100, "#a5825f"]]) {
            for (const t of cells) if (t.shore.length) tile(c, t.x, t.y + dy, width, color);
        }
        for (const t of cells) {
            tile(c, t.x, t.y, step + 1.2, ["#9dcc7b", "#a7d27e", "#a5d17d", "#a8d383"][t.seed % 4]);
            for (const [i, j] of t.shore) {
                axes(c, t, i, j);
                c.fillStyle = "#b9d981";
                c.fillRect(43, -49, 6, 98);
                c.fillStyle = "#efd6a1";
                c.fillRect(47, -49, 3, 98);
                for (let k = 0; k < 12; k++) {
                    const h = hash(t.key + i + j + k);
                    c.fillStyle = h % 2 ? "#95be69" : "#c3dd8b";
                    c.fillRect(32 + h % 15, -42 + k * 7, 1.7, 2.8);
                }
                c.restore();
            }
        }
    }

    function streets(c, cells) {
        for (const t of cells) {
            if (t.plot) {
                axes(c, t, 1, 0);
                c.fillStyle = "#798687";
                c.fillRect(-49, -49, 98.3, 98.3);
                c.fillStyle = "#536b70";
                c.fillRect(-42, -42, 84, 84);
                c.fillStyle = "#ddd8bd";
                c.fillRect(-41, -41, 82, 82);
                c.fillStyle = "#c8c8ac";
                c.fillRect(-37, -37, 74, 74);
                c.fillStyle = t.plot.free ? "#accf7e" : "#b8d08e";
                c.fillRect(-36, -36, 72, 72);
                c.restore();
            }
            for (const [i, j] of t.roads) {
                axes(c, t, i, j);
                c.fillStyle = "#728084";
                c.fillRect(42, -49.4, 7.3, 98.8);
                c.fillStyle = "#606f72";
                c.fillRect(42, -42, 0.8, 84);
                c.fillStyle = "#d5cfac";
                for (let p = -23; p < 24; p += 14) c.fillRect(48.3, p, .75, 7);
                if (t.plot) {
                    for (let p = -36; p <= 36; p += 9) {
                        c.fillStyle = "#c5c3ab";
                        c.fillRect(37, p, 3.8, .7);
                    }
                    for (const p of [-38, 33]) {
                        c.fillStyle = "#e4e1cd";
                        for (let x = 43; x < 49; x += 2.3) c.fillRect(x, p, 1.2, 4.8);
                    }
                }
                c.restore();
            }
        }
    }

    function park(c, t) {
        c.save();
        c.translate(t.x, t.y);
        for (let k = 0; k < 26; k++) {
            const n = hash(t.key + ":" + k);
            const a = n % 81 - 40;
            const b = (n >>> 10) % 81 - 40;
            dot(c, a - b, (a + b) / 2, 1 + n % 4, .6 + n % 2, n % 3 ? "#93c070" : "#badc83");
            if (n % 9 === 2) dot(c, a - b + 1, (a + b) / 2 - 1, 1, 1.2, "#fff4c5");
        }
        if (t.seed % 7 === 3 && t.roads.length) {
            CityArt.building(c, "park", t.seed);
        } else {
            const trees = [];
            const n = 3 + t.seed % 6;
            for (let i = 0; i < n; i++) {
                const h = hash(i + t.key);
                const a = -31 + (i % 3) * 24 + h % 11;
                const b = -32 + Math.floor(i / 3) * 25 + (h >>> 10) % 12;
                trees.push({ x: a - b, y: (a + b) / 2, h });
            }
            trees.sort((a, b) => a.y - b.y);
            for (const tree of trees) {
                c.save();
                c.translate(tree.x, tree.y);
                const s = .8 + tree.h % 60 / 100;
                c.scale(s, s);
                CityArt.tree(c, tree.h);
                c.restore();
            }
        }
        c.restore();
    }

    function roadside(c, t) {
        c.save();
        c.translate(t.x, t.y);
        const side = t.seed % 2 ? -1 : 1;
        if (t.seed % 3 !== 0) {
            c.save();
            c.translate(side * 56, 5);
            c.scale(.79, .79);
            CityArt.tree(c, t.seed);
            c.restore();
        }
        const x = -side * 34, y = 21;
        dot(c, x + 2, y, 4, 1.1, "#657c7380");
        shape(c, [[x, y], [x, y - 13], [x + 3, y - 14]], null, "#425158", 1.3);
        dot(c, x + 3, y - 14, 2.1, 1.7, "#fff7c5");
        if (t.seed % 3 === 1) {
            axes(c, { x: 0, y: 0 }, side < 0 ? 0 : 1, side < 0 ? 1 : 0);
            c.fillStyle = "#925839";
            c.fillRect(36, 5, 3.3, 11);
            c.fillStyle = "#f5c980";
            c.fillRect(36, 5, 1.6, 11);
            c.restore();
        }
        c.restore();
    }

    function marina(c, tile, direction) {
        const i = direction === 0 ? 1 : 0;
        const j = 1 - i;
        axes(c, tile, i, j);
        c.fillStyle = "#487b7680";
        c.fillRect(45, 5, 42, 10);
        c.fillRect(77, -2, 11, 34);
        c.fillStyle = "#976846";
        c.fillRect(41, 2, 42, 10);
        c.fillRect(74, -5, 11, 34);
        c.fillStyle = "#dfb376";
        for (let k = 0; k < 10; k++) c.fillRect(42 + k * 3.2, 2, 2.8, 9);
        for (let k = 0; k < 10; k++) c.fillRect(74, -5 + k * 3.3, 10, 2.9);
        c.restore();
        c.save();
        c.translate(tile.x + (i - j) * 77, tile.y + 51);
        dot(c, 1, 2, 15, 4, "#40717785");
        shape(c, [[-13, -2], [12, -3], [8, 2], [-7, 3]], "#2a6375");
        shape(c, [[-13, -3], [12, -4], [10, -1], [-10, .5]], "#f7ede1");
        shape(c, [[0, -3], [0, -27], [9, -6]], "#fff6dc", "#647c78", .6);
        shape(c, [[-1, -5], [-2, -21], [-11, -6]], "#ec7550");
        c.restore();
    }

    function ferry(c, x, y, direction) {
        c.save();
        c.translate(x, y);
        c.scale(direction, 1);
        for (let k = 0; k < 6; k++) {
            dot(c, -25 - k * 6, 4 + Math.sin(k * 3) * k, 4, 1, "#c0ece4");
            dot(c, -25 - k * 6, -1 - Math.sin(k * 3) * k, 3, .9, "#b2e6dc");
        }
        dot(c, 1, 3, 26, 5, "#388a97");
        shape(c, [[-24, -4], [24, -5], [15, 3], [-19, 4]], "#254f62");
        shape(c, [[-24, -5], [24, -6], [21, -3], [-22, -2]], "#da6b42");
        shape(c, [[-22, -5], [19, -6], [10, -11], [-19, -10]], "#f7eac6");
        c.fillStyle = "#fcf3dd";
        c.fillRect(-15, -15, 25, 8);
        c.fillStyle = "#427a8b";
        for (let i = 0; i < 5; i++) c.fillRect(-13 + i * 5, -14, 3.4, 4);
        c.fillStyle = "#294651";
        c.fillRect(-11, -21, 4, 6);
        c.fillStyle = "#d05e44";
        c.fillRect(-11, -21, 4, 2);
        c.restore();
    }

    window.CityLandscape = { xy, hash, step, land, water, sand, streets, park, tile, roadside, marina, ferry, shape, dot };
})();
