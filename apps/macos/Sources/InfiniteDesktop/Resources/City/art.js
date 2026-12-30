"use strict";

(() => {
    const point = (u, v, h = 0) => [u - v, (u + v) / 2 - h];
    const ink = "#344b54";
    const stone = { left: "#f4e4c2", right: "#b7ac94", top: "#fff0d4" };
    const foundation = { left: "#c7ba9e", right: "#96998a", top: "#dfd5ba" };
    const brick = { left: "#d99b76", right: "#a67059", top: "#efbc8e" };
    const teal = { left: "#79b5a8", right: "#487e82", top: "#b6d7bf" };
    const slate = { left: "#647986", right: "#465b6d", top: "#8da3a7" };
    const coralRoofs = [
        { near: "#c3644c", far: "#eea172", edge: "#924c43" },
        { near: "#b87552", far: "#e7af76", edge: "#805f49" },
        { near: "#b9544f", far: "#e89473", edge: "#8d4a47" },
    ];
    const greenRoofs = [
        { near: "#4e8d83", far: "#a0c4a5", edge: "#3c686b" },
        { near: "#5d9392", far: "#a4c5b7", edge: "#385e68" },
    ];

    function variation(seed, salt, count) {
        let value = (seed + Math.imul(salt + 1, 0x9e3779b1)) >>> 0;
        value = Math.imul(value ^ (value >>> 16), 0x85ebca6b);
        value = Math.imul(value ^ (value >>> 13), 0xc2b2ae35);
        return ((value ^ (value >>> 16)) >>> 0) % count;
    }

    function polygon(ctx, vertices, fill, outline = null, width = 0.7) {
        ctx.beginPath();
        ctx.moveTo(...vertices[0]);
        for (let i = 1; i < vertices.length; i++) ctx.lineTo(...vertices[i]);
        ctx.closePath();
        if (fill) {
            ctx.fillStyle = fill;
            ctx.fill();
        }
        if (outline) {
            ctx.strokeStyle = outline;
            ctx.lineWidth = width;
            ctx.stroke();
        }
    }

    function line(ctx, vertices, color, width = 1) {
        ctx.beginPath();
        ctx.moveTo(...vertices[0]);
        for (let i = 1; i < vertices.length; i++) ctx.lineTo(...vertices[i]);
        ctx.strokeStyle = color;
        ctx.lineWidth = width;
        ctx.stroke();
    }

    function ellipse(ctx, x, y, rx, ry, color, outline = null, width = 0.7) {
        ctx.beginPath();
        ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.fill();
        if (outline) {
            ctx.strokeStyle = outline;
            ctx.lineWidth = width;
            ctx.stroke();
        }
    }

    function worldPolygon(ctx, vertices, fill, outline = null, width = 0.7) {
        polygon(ctx, vertices.map(p => point(...p)), fill, outline, width);
    }

    function worldLine(ctx, vertices, color, width = 1) {
        line(ctx, vertices.map(p => point(...p)), color, width);
    }

    function bounds(u0, v0, u1, v1) {
        return { u0, v0, u1, v1 };
    }

    function expand(b, n) {
        return bounds(b.u0 - n, b.v0 - n, b.u1 + n, b.v1 + n);
    }

    function slab(ctx, b, high, color, outline = ink) {
        worldPolygon(ctx, [
            [b.u0, b.v0, high], [b.u1, b.v0, high],
            [b.u1, b.v1, high], [b.u0, b.v1, high],
        ], color, outline);
    }

    function block(ctx, b, bottom, top, colors, outline = ink) {
        worldPolygon(ctx, [
            [b.u0, b.v1, bottom], [b.u1, b.v1, bottom],
            [b.u1, b.v1, top], [b.u0, b.v1, top],
        ], colors.left, outline);
        worldPolygon(ctx, [
            [b.u1, b.v0, bottom], [b.u1, b.v1, bottom],
            [b.u1, b.v1, top], [b.u1, b.v0, top],
        ], colors.right, outline);
        slab(ctx, b, top, colors.top, outline);
    }

    function shadow(ctx, b) {
        ctx.save();
        ctx.translate(3, 2);
        slab(ctx, expand(b, 3), 0, "rgba(48,70,67,0.14)", null);
        ctx.restore();
        slab(ctx, b, 0, "rgba(48,63,57,0.21)", null);
    }

    function plinth(ctx, b, height = 4) {
        shadow(ctx, b);
        block(ctx, b, 0, height, foundation);
        const edge = point(b.u0, b.v1, height - 1);
        const corner = point(b.u1, b.v1, height - 1);
        line(ctx, [edge, corner], "#e7dbc2", 0.8);
    }

    function facade(ctx, b, side, paint) {
        ctx.save();
        if (side === "left") {
            ctx.transform(1, 0.5, 0, -1, -b.v1, b.v1 / 2);
        } else {
            ctx.transform(-1, 0.5, 0, -1, b.u1, b.u1 / 2);
        }
        paint();
        ctx.restore();
    }

    function rect(ctx, x, y, w, h, color) {
        ctx.fillStyle = color;
        ctx.fillRect(x, y, w, h);
    }

    function glassWindow(ctx, x, y, w, h, arched = false, frame = "#eee4ce") {
        ctx.save();
        const radius = arched ? w / 2 : 0;
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(x + w, y);
        ctx.lineTo(x + w, y + h - radius);
        if (radius) ctx.arc(x + radius, y + h - radius, radius, 0, Math.PI);
        else {
            ctx.lineTo(x + w, y + h);
            ctx.lineTo(x, y + h);
        }
        ctx.closePath();
        ctx.fillStyle = "#294959";
        ctx.fill();
        ctx.strokeStyle = frame;
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.clip();
        rect(ctx, x + 1, y + h * 0.46, w - 2, h * 0.5, "#628e97");
        polygon(ctx, [[x + 1, y + h - 1], [x + w * 0.65, y + h - 1],
            [x + 1, y + 2]], "rgba(211,237,229,0.23)");
        line(ctx, [[x + w / 2, y], [x + w / 2, y + h]], frame, 0.8);
        line(ctx, [[x, y + h * 0.47], [x + w, y + h * 0.47]], frame, 0.8);
        ctx.restore();
        rect(ctx, x - 1.5, y - 1, w + 3, 1.5, frame);
    }

    function door(ctx, x, y, w, h, color = "#345563", frame = "#e9d5b4") {
        rect(ctx, x - 1.5, y, w + 3, h + 1.5, frame);
        rect(ctx, x, y, w, h, color);
        rect(ctx, x + 1.6, y + h * 0.46, w - 3.2, h * 0.43, "#9dc1bd");
        rect(ctx, x + w / 2 - 0.5, y, 1, h, frame);
        rect(ctx, x + w / 2 + 1.1, y + h * 0.35, 1, 1.2, "#efd29a");
    }

    function windows(ctx, min, max, low, count, w, h, arched = false, frame) {
        const step = (max - min) / count;
        for (let i = 0; i < count; i++) {
            glassWindow(ctx, min + (i + 0.5) * step - w / 2, low, w, h, arched, frame);
        }
    }

    function masonry(ctx, b, side, levels) {
        facade(ctx, b, side, () => {
            const min = side === "left" ? b.u0 : b.v0;
            const max = side === "left" ? b.u1 : b.v1;
            for (const h of levels) line(ctx, [[min, h], [max, h]], "#ad907452", 0.65);
            for (let i = 0; i < levels.length; i++) {
                for (let x = min + 6 + (i % 2) * 6; x < max - 4; x += 12) {
                    line(ctx, [[x, levels[i]], [x, levels[i] + 3]], "#ad907452", 0.65);
                }
            }
        });
    }

    function roof(ctx, b, base, peak, colors, gableColor = stone.right) {
        const e = expand(b, 2.5);
        const mid = (e.v0 + e.v1) / 2;
        worldPolygon(ctx, [
            [e.u0, e.v0, base], [e.u1, e.v0, base],
            [e.u1, mid, peak], [e.u0, mid, peak],
        ], colors.far, colors.edge);
        worldPolygon(ctx, [
            [e.u1, e.v0, base], [e.u1, e.v1, base], [e.u1, mid, peak],
        ], gableColor, colors.edge);
        worldPolygon(ctx, [
            [e.u0, mid, peak], [e.u1, mid, peak],
            [e.u1, e.v1, base], [e.u0, e.v1, base],
        ], colors.near, colors.edge);
        for (let t = 0.23; t < 1; t += 0.23) {
            const v = mid + (e.v1 - mid) * t;
            const h = peak + (base - peak) * t;
            worldLine(ctx, [[e.u0, v, h], [e.u1, v, h]], colors.edge + "70", 0.7);
        }
        for (let u = e.u0 + 7; u < e.u1 - 2; u += 8) {
            worldLine(ctx, [[u, mid, peak], [u, mid + (e.v1 - mid) * 0.9,
                base + (peak - base) * 0.1]], colors.edge + "50", 0.6);
        }
        worldLine(ctx, [[e.u0, mid, peak], [e.u1, mid, peak]], colors.far, 2.1);
        worldLine(ctx, [[e.u0, e.v1, base], [e.u1, e.v1, base]], colors.edge, 2);
        worldLine(ctx, [[e.u1, e.v0, base], [e.u1, mid, peak], [e.u1, e.v1, base]], colors.edge, 1.7);
    }

    function placeTree(ctx, u, v, seed, scale = 1, height = 0) {
        ctx.save();
        ctx.translate(...point(u, v, height));
        ctx.scale(scale, scale);
        drawTree(ctx, seed);
        ctx.restore();
    }

    function planter(ctx, u, v, seed, h = 0) {
        const b = bounds(u - 4, v - 4, u + 4, v + 4);
        block(ctx, b, h, h + 3, { left: "#cc9470", right: "#ae705b", top: "#66554b" });
        const [x, y] = point(u, v, h + 3);
        ellipse(ctx, x, y - 3.5, 5, 4.5, "#356d57", "#3e594b");
        ellipse(ctx, x - 1.8, y - 5.6, 3.9, 3, "#86a96a");
        ellipse(ctx, x + 1.6, y - 5, 2.1, 2.5,
            ["#f3d394", "#f2ac80", "#edb9ac"][variation(seed, 12, 3)]);
    }

    function steps(ctx, b, u0, u1, deck) {
        block(ctx, bounds(u0, b.v1, u1, b.v1 + 7), 0, deck / 2, foundation);
        block(ctx, bounds(u0, b.v1, u1, b.v1 + 3.5), deck / 2, deck, stone);
    }

    function crate(ctx, u, v, height = 0, size = 7) {
        const b = bounds(u, v, u + size, v + size);
        block(ctx, b, height, height + size * 0.8,
            { left: "#c69b65", right: "#946e4e", top: "#e4c18a" });
        worldLine(ctx, [[u, v + size, height], [u + size, v + size, height + size * 0.8]], "#876547", 1);
        worldLine(ctx, [[u + size, v, height], [u + size, v + size, height + size * 0.8]], "#765e49", 1);
    }

    function bench(ctx, u, v, w = 14, ground = 0) {
        ctx.save();
        ctx.translate(0, -ground);
        const b = bounds(u, v, u + w, v + 4);
        for (const x of [u + 2, u + w - 2]) {
            worldLine(ctx, [[x, v, 0], [x, v, 6], [x, v + 4, 6], [x, v + 4, 0]], "#56696d", 1.4);
        }
        block(ctx, b, 5, 6.4, { left: "#b78352", right: "#936748", top: "#dcb47a" });
        worldPolygon(ctx, [[u, v, 7], [u + w, v, 7], [u + w, v, 11], [u, v, 11]], "#c18e5a", "#8f6f4d");
        worldLine(ctx, [[u, v, 9.3], [u + w, v, 9.3]], "#987048", 0.7);
        ctx.restore();
    }

    function clock(ctx, x, y, hour) {
        ellipse(ctx, x, y, 6.2, 6.2, "#aa8f69");
        ellipse(ctx, x, y, 5.1, 5.1, "#fff1cc", "#705f51", 0.8);
        for (let a = 0; a < 4; a++) {
            const angle = a * Math.PI / 2;
            line(ctx, [[x + Math.cos(angle) * 3.6, y + Math.sin(angle) * 3.6],
                [x + Math.cos(angle) * 4.3, y + Math.sin(angle) * 4.3]], "#806b54", 0.8);
        }
        const angle = hour * Math.PI / 6;
        line(ctx, [[x + Math.sin(angle) * 2.8, y + Math.cos(angle) * 2.8], [x, y],
            [x - 3, y + 1.9]], "#304a55", 0.9);
    }

    function hall(ctx, seed) {
        const base = bounds(-31, -29, 31, 29);
        const body = bounds(-27, -25, 27, 21);
        const roofColors = coralRoofs[variation(seed, 1, coralRoofs.length)];
        plinth(ctx, base);
        block(ctx, body, 4, 29, stone);
        masonry(ctx, body, "left", [9, 17, 24]);
        facade(ctx, body, "left", () => {
            glassWindow(ctx, -23, 9, 10, 15, true);
            glassWindow(ctx, 13, 9, 10, 15, true);
            door(ctx, -7, 4, 14, 16);
            rect(ctx, -9.5, 21, 19, 2, "#bca785");
        });
        facade(ctx, body, "right", () => windows(ctx, -23, 20, 9, 3, 8, 15, true, "#ddd0ad"));
        steps(ctx, body, -10, 10, 4);
        block(ctx, expand(body, 1.5), 27, 31, stone);
        roof(ctx, body, 31, 45, roofColors);

        const tower = bounds(-16, -12, 9, 12);
        block(ctx, expand(tower, 1.8), 37, 42, stone);
        block(ctx, tower, 42, 66, stone);
        facade(ctx, tower, "left", () => {
            clock(ctx, -3.5, 56, 10 + variation(seed, 11, 3));
            rect(ctx, -14, 43, 2, 22, "#fff0cb");
            rect(ctx, 5, 43, 2, 22, "#fff0cb");
        });
        facade(ctx, tower, "right", () => clock(ctx, 0, 56, 10 + variation(seed, 11, 3)));
        block(ctx, expand(tower, 2), 65, 69, foundation);
        const apex = [-3.5, 0, 88];
        worldPolygon(ctx, [[tower.u0 - 4, tower.v1 + 4, 69],
            [tower.u1 + 4, tower.v1 + 4, 69], apex], "#4c807c", "#375e64");
        worldPolygon(ctx, [[tower.u1 + 4, tower.v0 - 4, 69],
            [tower.u1 + 4, tower.v1 + 4, 69], apex], "#315f68", "#375e64");
        worldLine(ctx, [apex, [-3.5, 0, 94]], "#b98c49", 1.8);
        ellipse(ctx, ...point(-3.5, 0, 95), 1.7, 1.7, "#f4ca72");
        for (const u of [-21, 21]) planter(ctx, u, 25, seed + u, 4);
    }

    function readingRoom(ctx, seed) {
        const base = bounds(-31, -28, 31, 28);
        const b = bounds(-27, -24, 23, 16);
        const roofColors = greenRoofs[variation(seed, 2, greenRoofs.length)];
        plinth(ctx, base);
        block(ctx, b, 4, 11, stone);
        block(ctx, b, 11, 34, teal);
        for (const side of ["left", "right"]) {
            facade(ctx, b, side, () => {
                const low = side === "left" ? b.u0 : b.v0;
                const high = side === "left" ? b.u1 : b.v1;
                const count = side === "left" ? 4 : 3;
                const step = (high - low) / count;
                for (let i = 0; i < count; i++) {
                    const x = low + step * i + 1.5;
                    const w = step - 3;
                    rect(ctx, x, 13, w, 19, "#31585d");
                    rect(ctx, x + 1, 22, w - 2, 9, "#8fbeb0");
                    for (let j = 0; j < 3; j++) {
                        rect(ctx, x + 2, 14 + j * 3.2, w - 4, 1, "#b6a584");
                        for (let k = 0; k < Math.floor((w - 4) / 2); k++) {
                            const color = ["#d7b96e", "#bb846d", "#95b3a4"][variation(seed, i * 41 + j * 7 + k, 3)];
                            rect(ctx, x + 2 + k * 2, 15 + j * 3.2, 1.5,
                                1.1 + variation(seed, k + i, 2) * 0.7, color);
                        }
                    }
                    line(ctx, [[x + w / 2, 13], [x + w / 2, 32]], "#abcbb3", 1);
                    polygon(ctx, [[x + 1, 30], [x + w * 0.7, 30], [x + 1, 15]], "#d7ecdb35");
                    rect(ctx, x - 1, 11, w + 2, 2.2, "#e8dbb7");
                }
            });
        }
        block(ctx, expand(b, 1.4), 33, 36, teal);
        roof(ctx, b, 36, 52, roofColors, teal.right);

        const vestibule = bounds(-7, 16, 8, 23);
        block(ctx, vestibule, 4, 24, stone);
        facade(ctx, vestibule, "left", () => door(ctx, -5, 4, 11, 16, "#477b78"));
        block(ctx, expand(vestibule, 1.4), 24, 26, teal);
        steps(ctx, vestibule, -6, 7, 4);
        planter(ctx, -24, 22, seed, 4);
        bench(ctx, 13, 23, 13, 4);
    }

    function studio(ctx, seed) {
        const base = bounds(-31, -30, 31, 29);
        const b = bounds(-28, -26, 26, 22);
        plinth(ctx, base);
        block(ctx, b, 4, 30, brick);
        masonry(ctx, b, "left", [8, 16, 22, 27]);
        masonry(ctx, b, "right", [8, 16, 22, 27]);
        facade(ctx, b, "left", () => {
            glassWindow(ctx, -25, 9, 16, 17, false, "#ead1ad");
            door(ctx, -4, 4, 12, 19, "#486470", "#b87853");
            glassWindow(ctx, 13, 9, 10, 17, false, "#ead1ad");
        });
        facade(ctx, b, "right", () => windows(ctx, -24, 20, 9, 3, 11, 17, false, "#ddbc99"));
        block(ctx, expand(b, 1), 29, 32, foundation);
        const mid = (b.v0 + b.v1) / 2;
        const colors = coralRoofs[variation(seed, 3, coralRoofs.length)];
        roof(ctx, bounds(b.u0, b.v0, b.u1, mid), 32, 44, colors, brick.right);
        roof(ctx, bounds(b.u0, mid, b.u1, b.v1), 32, 45, colors, brick.right);
        const vent = bounds(13, -23, 22, -14);
        block(ctx, vent, 38, 53, slate);
        block(ctx, expand(vent, 1.3), 53, 55, slate);
        steps(ctx, b, -4, 8, 4);
        crate(ctx, 13, 22, 4, 6);
        crate(ctx, 20, 22, 4, 5);
        planter(ctx, -22, 25, seed, 4);
    }

    function dome(ctx, u, v, radius, bottom, rise) {
        const ring = (r, h) => Array.from({ length: 25 }, (_, i) => {
            const a = i * Math.PI * 2 / 24;
            return [u + Math.cos(a) * r, v + Math.sin(a) * r, h];
        });
        const [x, y] = point(u, v, bottom);
        const screenRadius = radius * Math.SQRT2;
        ellipse(ctx, x, y, screenRadius, screenRadius / 2, "#4c8582", "#396976");
        ctx.beginPath();
        ctx.moveTo(x - screenRadius, y);
        ctx.bezierCurveTo(x - screenRadius, y - rise * 0.77,
            x - screenRadius * 0.6, y - rise, x, y - rise);
        ctx.bezierCurveTo(x + screenRadius * 0.6, y - rise,
            x + screenRadius, y - rise * 0.77, x + screenRadius, y);
        ctx.bezierCurveTo(x + screenRadius * 0.5, y + screenRadius * 0.68,
            x - screenRadius * 0.5, y + screenRadius * 0.68, x - screenRadius, y);
        ctx.closePath();
        ctx.fillStyle = "#93c9c4";
        ctx.fill();
        ctx.strokeStyle = "#4b7c83";
        ctx.lineWidth = 1;
        ctx.stroke();
        ellipse(ctx, x - screenRadius * 0.31, y - rise * 0.57,
            screenRadius * 0.36, rise * 0.28, "#c0e4d4");
        for (const angle of [0, Math.PI / 4, Math.PI / 2, Math.PI * 3 / 4]) {
            const vertices = Array.from({ length: 13 }, (_, i) => {
                const a = i * Math.PI / 12;
                return [u + radius * Math.cos(a) * Math.cos(angle),
                    v + radius * Math.cos(a) * Math.sin(angle), bottom + rise * Math.sin(a)];
            });
            worldLine(ctx, vertices, "#5e969a", 0.85);
        }
        worldLine(ctx, ring(radius, bottom), "#3f6f7b", 1.8);
        ellipse(ctx, ...point(u, v, bottom + rise + 1), 3.5, 1.8, "#e9dcab", "#658e8c");
    }

    function lab(ctx, seed) {
        const base = bounds(-31, -29, 31, 29);
        const b = bounds(-27, -25, 26, 23);
        plinth(ctx, base);
        block(ctx, b, 4, 23, stone);
        facade(ctx, b, "left", () => {
            windows(ctx, -27, 4, 8, 3, 8, 12);
            door(ctx, 8, 4, 13, 16, "#56938c");
        });
        facade(ctx, b, "right", () => windows(ctx, -24, 23, 8, 4, 8, 12, false, "#ddd3b4"));
        block(ctx, expand(b, 1.3), 22, 26, teal);

        const annex = bounds(-23, -22, -4, 18);
        block(ctx, annex, 26, 42, teal);
        facade(ctx, annex, "left", () => glassWindow(ctx, -20, 27, 13, 13, false, "#b4d7bf"));
        facade(ctx, annex, "right", () => windows(ctx, -21, 16, 27, 4, 7, 13, false, "#b4d7bf"));
        roof(ctx, annex, 42, 51, greenRoofs[variation(seed, 5, greenRoofs.length)], teal.right);
        block(ctx, bounds(-1, -22, 23, 2), 26, 31, teal);
        dome(ctx, 11, -10, 12.8, 31, 22 + variation(seed, 4, 3));
        for (const u of [-18, 23]) planter(ctx, u, 25, seed + u, 4);
        steps(ctx, b, 8, 21, 4);
    }

    function terminal(ctx, seed) {
        const base = bounds(-33, -27, 33, 28);
        const b = bounds(-28, -24, 27, 10);
        plinth(ctx, base);
        block(ctx, b, 4, 29, stone);
        facade(ctx, b, "left", () => {
            glassWindow(ctx, -24, 8, 13, 16, true);
            door(ctx, -7, 4, 16, 18, "#365c6b");
            glassWindow(ctx, 13, 8, 10, 16, true);
        });
        facade(ctx, b, "right", () => windows(ctx, -22, 8, 8, 3, 8, 16, true, "#ddd0ad"));
        block(ctx, expand(b, 1.3), 28, 32, foundation);
        roof(ctx, b, 32, 44,
            greenRoofs[variation(seed, 6, greenRoofs.length)]);
        const canopy = bounds(-27, 10, 27, 24);
        for (const u of [-25, -8, 9, 25]) {
            worldLine(ctx, [[u, 23, 4], [u, 23, 21]], "#3a6570", 2.1);
            worldLine(ctx, [[u, 23, 15], [u, 17, 21]], "#4c7581", 1);
        }
        worldPolygon(ctx, [[canopy.u0, canopy.v0, 25], [canopy.u1, canopy.v0, 25],
            [canopy.u1, canopy.v1, 20], [canopy.u0, canopy.v1, 20]], "#f2d396", "#8d7e58");
        for (let u = canopy.u0; u < canopy.u1; u += 12) {
            const end = Math.min(canopy.u1, u + 7);
            worldPolygon(ctx, [[u, canopy.v0, 25], [end, canopy.v0, 25],
                [end, canopy.v1, 20], [u, canopy.v1, 20]], "#deb061");
        }
        worldLine(ctx, [[canopy.u0, canopy.v1, 20], [canopy.u1, canopy.v1, 20]], "#8b7345", 2);
        bench(ctx, -24, 24, 13, 4);
        bench(ctx, 11, 24, 12, 4);
    }

    function tower(ctx, seed) {
        const base = bounds(-29, -27, 29, 28);
        const podium = bounds(-25, -23, 25, 23);
        const core = bounds(-21, -19, 21, 17);
        const upper = bounds(-16, -17, 17, 12);
        const tint = variation(seed, 7, 2) ? stone : { left: "#e2d4b7", right: "#a7afb0", top: "#e8e9d7" };
        plinth(ctx, base);
        block(ctx, podium, 4, 19, stone);
        facade(ctx, podium, "left", () => {
            glassWindow(ctx, -21, 7, 12, 10);
            door(ctx, -5, 4, 11, 13);
            glassWindow(ctx, 10, 7, 11, 10);
        });
        facade(ctx, podium, "right", () => windows(ctx, -22, 20, 7, 3, 10, 10));
        block(ctx, expand(podium, 1), 18, 21, foundation);
        block(ctx, core, 21, 50, tint);
        for (const side of ["left", "right"]) {
            facade(ctx, core, side, () => {
                const low = side === "left" ? core.u0 : core.v0;
                const high = side === "left" ? core.u1 : core.v1;
                for (const h of [24, 35]) windows(ctx, low + 1, high - 1, h, 4, 7.2, 8, false, "#dce1cc");
                rect(ctx, low, 46, high - low, 2, "#91aaa7");
            });
        }
        block(ctx, expand(core, 1.1), 49, 52, foundation);
        block(ctx, upper, 52, 77, tint);
        for (const side of ["left", "right"]) {
            facade(ctx, upper, side, () => {
                const low = side === "left" ? upper.u0 : upper.v0;
                const high = side === "left" ? upper.u1 : upper.v1;
                for (const h of [55, 65]) windows(ctx, low, high, h, 3, 7.8, 7.5, false, "#dce1cc");
            });
        }
        block(ctx, expand(upper, 1.7), 76, 79, teal);
        const pent = bounds(-11, -12, 2, -1);
        block(ctx, pent, 79, 87, slate);
        block(ctx, expand(pent, 0.8), 87, 88.5, teal);
        worldLine(ctx, [[2, -1, 88.5], [2, -1, 97]], "#5a7474", 1.5);
        worldLine(ctx, [[-2, -1, 94], [6, -1, 94]], "#5a7474", 1.2);
        planter(ctx, 10, 5, seed, 79);
        planter(ctx, -20, 24, seed + 1, 4);
        planter(ctx, 20, 24, seed + 2, 4);
    }

    function workshop(ctx, seed) {
        const base = bounds(-31, -29, 32, 28);
        const b = bounds(-27, -25, 25, 18);
        plinth(ctx, base);
        block(ctx, b, 4, 28, stone);
        facade(ctx, b, "left", () => {
            const x = -24;
            rect(ctx, x, 4, 23, 20, "#baa27b");
            rect(ctx, x + 2, 4, 19, 18, "#51666a");
            rect(ctx, x + 3, 4, 17, 12, "#c5a77d");
            for (let h = 6; h <= 15; h += 3) line(ctx, [[x + 3, h], [x + 20, h]], "#967955", 0.9);
            glassWindow(ctx, 6, 9, 15, 15, false, "#d5b787");
        });
        facade(ctx, b, "right", () => windows(ctx, -24, 17, 8, 3, 9, 15, false, "#d4c0a0"));
        block(ctx, expand(b, 1), 27, 31, brick);
        roof(ctx, b, 31, 46, greenRoofs[variation(seed, 8, greenRoofs.length)]);
        const stack = bounds(-18, -22, -10, -14);
        block(ctx, stack, 33, 56, brick);
        block(ctx, expand(stack, 1), 54, 57, slate);
        const canopy = bounds(-24, 18, -1, 25);
        for (const u of [canopy.u0, canopy.u1]) {
            worldLine(ctx, [[u, 25, 4], [u, 25, 20]], "#6b6650", 1.8);
        }
        worldPolygon(ctx, [[canopy.u0, 18, 23], [canopy.u1, 18, 23],
            [canopy.u1, 25, 20], [canopy.u0, 25, 20]], "#e9ba66", "#9c7c46");
        worldLine(ctx, [[canopy.u0, 25, 20], [canopy.u1, 25, 20]], "#a67640", 2);
        crate(ctx, 6, 20, 4, 8);
        crate(ctx, 15, 22, 4, 6);
        crate(ctx, 9, 21, 10.4, 5);
    }

    function mill(ctx, seed) {
        const base = bounds(-31, -29, 32, 29);
        const b = bounds(-26, -23, 24, 19);
        plinth(ctx, base);
        block(ctx, b, 4, 28, brick);
        for (const side of ["left", "right"]) masonry(ctx, b, side, [8, 12, 16, 20, 24]);
        facade(ctx, b, "left", () => {
            windows(ctx, -26, 6, 8, 3, 8, 16, true);
            door(ctx, 9, 4, 11, 17, "#375861");
        });
        facade(ctx, b, "right", () => windows(ctx, -21, 17, 8, 4, 7.6, 15, true, "#ecc396"));
        block(ctx, expand(b, 1), 26, 29, foundation);
        for (const v of [-23, -9, 5]) {
            worldPolygon(ctx, [[-27, v, 30], [25, v, 30], [25, v + 10, 40], [-27, v + 10, 40]], "#668896", ink);
            worldPolygon(ctx, [[25, v, 29], [25, v + 14, 29], [25, v + 10, 40]], "#b27855", ink);
            worldPolygon(ctx, [[-27, v + 10, 40], [25, v + 10, 40], [25, v + 14, 29], [-27, v + 14, 29]], "#9fd3d3", ink);
            for (let u = -25; u <= 25; u += 7) {
                worldLine(ctx, [[u, v + 10, 40], [u, v + 14, 29]], "#516675", 1.5);
            }
            worldLine(ctx, [[-27, v + 10, 40], [25, v + 10, 40]], "#f6dc9c", 1.5);
        }
        for (const [u, top] of [[-22, 77], [-11, 60]]) {
            const stack = bounds(u, -22, u + 6, -16);
            block(ctx, stack, 38, top, brick);
            for (let h = top - 8; h > 40; h -= 15) block(ctx, stack, h - 6, h, stone);
            block(ctx, expand(stack, 1), top - 2, top, slate);
            slab(ctx, expand(stack, -1), top, ink);
        }
        steps(ctx, b, 8, 21, 4);
        crate(ctx, -19, 20, 4, 7);
        crate(ctx, -10, 21, 4, 5);
        planter(ctx, 26, 21, seed, 4);
    }

    function greenhouse(ctx, seed) {
        const base = bounds(-32, -28, 31, 29);
        plinth(ctx, base);
        slab(ctx, expand(base, -2), 4, "#82a85d", null);
        const wing = bounds(-28, -23, 26, 15);
        block(ctx, wing, 4, 21, teal);
        for (const side of ["left", "right"]) {
            facade(ctx, wing, side, () => {
                const min = side === "left" ? -26 : -21;
                const max = side === "left" ? 24 : 13;
                rect(ctx, min, 7, max - min, 13, side === "left" ? "#9ddcd6" : "#589ca8");
                for (let u = min; u < max; u += 6) {
                    line(ctx, [[u, 7], [u, 20]], "#f5e4ae", 1.5);
                    line(ctx, [[u + 1, 11], [u + 4, 16]], "#c7ffde", 1);
                }
            });
        }
        const glass = { near: "#68b8bf", far: "#c1eff0", edge: "#40858c" };
        roof(ctx, wing, 21, 36, glass, "#9cc0ab");
        const doorBay = bounds(-9, -16, 9, 23);
        block(ctx, doorBay, 4, 24, stone);
        facade(ctx, doorBay, "left", () => door(ctx, -6, 4, 12, 16, "#39867d"));
        facade(ctx, doorBay, "right", () => windows(ctx, -14, 22, 8, 4, 6, 12));
        roof(ctx, doorBay, 24, 38, glass);
        dome(ctx, 0, -3, 10.5, 35, 14);
        steps(ctx, doorBay, -7, 7, 4);
        for (const u of [-26, -16, 15, 25]) {
            planter(ctx, u, 21, seed + u, 4);
            const [x, y] = point(u, 21, 10);
            for (let k = 0; k < 4; k++) ellipse(ctx, x - 3 + k * 2, y - k % 2, 1.5, 1.4, k % 3 ? "#fff1ab" : "#ff8961");
        }
    }

    function signal(ctx, seed) {
        const base = bounds(-30, -30, 30, 28);
        const wing = bounds(-25, -22, 25, 19);
        plinth(ctx, base);
        block(ctx, wing, 4, 24, stone);
        facade(ctx, wing, "left", () => {
            door(ctx, -7, 4, 14, 15);
            for (const u of [-22, 10]) glassWindow(ctx, u, 8, 12, 12);
        });
        facade(ctx, wing, "right", () => windows(ctx, -20, 17, 8, 4, 7, 12));
        block(ctx, expand(wing, 1.5), 22, 25, slate);
        const tower = bounds(-19, -15, 15, 11);
        for (const h of [25, 36, 47]) {
            block(ctx, tower, h, h + 10, teal);
            for (const side of ["left", "right"]) {
                facade(ctx, tower, side, () => {
                    const start = side === "left" ? -18 : -14;
                    for (let u = start; u < -start - 3; u += 6) {
                        rect(ctx, u, h + .6, 4.6, 9, side === "left" ? "#266c85" : "#33556e");
                        rect(ctx, u, h + 5, 4.5, 3, side === "left" ? "#89d1d6" : "#73aabe");
                    }
                });
            }
            block(ctx, expand(tower, 1), h + 10, h + 11.8, stone);
        }
        block(ctx, bounds(-12, -12, 6, 4), 59, 65, slate);
        for (const x of [-8, 6]) line(ctx, [[x, -69], [0, -96]], "#bc6545", 2.5);
        line(ctx, [[-6, -74], [4, -80], [-3, -85], [2, -89]], "#ffdfa6", 1.3);
        line(ctx, [[0, -95], [0, -104]], ink, 1.5);
        ellipse(ctx, 0, -104, 2.3, 2.3, "#fe7550", ink);
        steps(ctx, wing, -8, 8, 4);
        planter(ctx, 17, 23, seed, 4);
        planter(ctx, -18, 23, seed + 1, 4);
    }

    function site(ctx, seed) {
        const base = bounds(-29, -27, 30, 27);
        plinth(ctx, base, 3);
        const frame = bounds(-23, -22, 22, 19);
        block(ctx, frame, 3, 8, foundation);
        block(ctx, bounds(-21, -20, 20, -15), 8, 22, brick);
        block(ctx, bounds(-21, -15, -15, 17), 8, 19, brick);
        const columns = [
            [frame.u0, frame.v0], [frame.u1, frame.v0], [frame.u0, frame.v1], [frame.u1, frame.v1],
        ];
        for (const [u, v] of columns.slice(0, 2)) {
            worldLine(ctx, [[u, v, 8], [u, v, 47]], "#7d8582", 2.3);
        }
        block(ctx, frame, 23, 26, foundation);
        block(ctx, bounds(-19, -18, 17, 14), 26, 29, stone);
        for (const [u, v] of columns.slice(2)) {
            worldLine(ctx, [[u, v, 8], [u, v, 47]], "#7d8582", 2.3);
        }
        block(ctx, frame, 45, 47, foundation);
        for (const h of [10, 29]) {
            worldLine(ctx, [[frame.u0, frame.v1, h], [frame.u1, frame.v1, h],
                [frame.u1, frame.v0, h]], "#c68b43", 2);
        }
        for (const u of [-23, -5, 13, 22]) {
            worldLine(ctx, [[u, 20, 3], [u, 20, 48]], "#d4a453", 1.6);
        }
        worldLine(ctx, [[-23, 20, 9], [-5, 20, 28], [13, 20, 9], [22, 20, 28]], "#a77a44");
        worldLine(ctx, [[-23, 20, 28], [-5, 20, 46], [13, 20, 28], [22, 20, 46]], "#a77a44");

        const mastU = 23;
        const mastV = -22;
        const beamHeight = 73 + variation(seed, 9, 5);
        for (const u of [mastU - 3, mastU + 3]) {
            worldLine(ctx, [[u, mastV, 3], [u, mastV, beamHeight + 8]], "#b38a46", 2);
        }
        for (let h = 7; h < beamHeight - 5; h += 8) {
            worldLine(ctx, [[mastU - 3, mastV, h], [mastU + 3, mastV, h + 8],
                [mastU - 3, mastV, h + 16]], "#dbb665", 1.25);
        }
        worldLine(ctx, [[-27, mastV, beamHeight], [31, mastV, beamHeight]], "#edba55", 3.4);
        worldLine(ctx, [[-27, mastV, beamHeight], [mastU, mastV, beamHeight + 8],
            [31, mastV, beamHeight]], "#b38a46", 1.3);
        crate(ctx, -20, 21, 3, 5);
        crate(ctx, -13, 21, 3, 5);
        for (const u of [7, 21]) {
            worldPolygon(ctx, [[u, 24, 3], [u + 3, 24, 3], [u + 1.5, 24, 8]], "#e4a054", "#9a7146");
        }
    }

    function hoist(ctx, seed, seconds) {
        const angle = seconds * .56 + seed * 1.45;
        const u = -12 + Math.cos(angle) * 10;
        const h = 52 + (1 + Math.cos(angle * 2)) * 5;
        const beam = 73 + variation(seed, 9, 5);
        const v = -22;
        block(ctx, bounds(u - 2, v - 2, u + 2, v + 2), beam - 3, beam, slate);
        worldLine(ctx, [[u, v, beam - 3], [u, v, h]], ink, .95);
        worldLine(ctx, [[u - 5, v, h - 4], [u, v, h], [u + 5, v, h - 4]], "#755337", 1);
        block(ctx, bounds(u - 6, v - 3, u + 6, v + 3), h - 8, h - 4, brick);
        for (const p of [-4, 4]) worldLine(ctx, [[u + p, v - 3, h - 4], [u + p, v + 3, h - 4], [u + p, v + 3, h - 8]], "#fce591", 1);
    }

    function park(ctx, seed) {
        const base = bounds(-30, -28, 30, 28);
        plinth(ctx, base, 3);
        slab(ctx, bounds(-27, -25, 27, 25), 3, "#86aa70", null);
        slab(ctx, bounds(-4, -28, 4, 28), 3, "#e9d8b2", null);
        slab(ctx, bounds(-30, -4, 30, 4), 3, "#e9d8b2", null);
        placeTree(ctx, -18, -15, seed, 0.94, 3);
        placeTree(ctx, 18, -17, seed + 1, 0.8, 3);
        const [x, y] = point(0, 0, 4);
        ellipse(ctx, x, y + 2, 17, 8, "#908e82", ink);
        ellipse(ctx, x, y, 17, 8, "#d8d4b1", "#6d8987");
        ellipse(ctx, x, y, 13.5, 6, "#6eb9b8", "#aecfbe");
        ellipse(ctx, x - 1, y - 0.5, 7, 3.8, "#a2d5ca");
        ellipse(ctx, x, y - 2, 3.3, 1.7, "#ebe2bc");
        line(ctx, [[x, y - 3], [x, y - 10]], "#e8f2d9", 1.8);
        ctx.beginPath();
        ctx.moveTo(x - 7, y - 1);
        ctx.quadraticCurveTo(x - 6, y - 10, x, y - 10);
        ctx.quadraticCurveTo(x + 6, y - 10, x + 7, y - 1);
        ctx.strokeStyle = "#d5f2e4";
        ctx.lineWidth = 1.1;
        ctx.stroke();
        ctx.save();
        ctx.translate(...point(10, 14, 3));
        bench(ctx, 0, 0, 14);
        ctx.restore();
        for (let i = 0; i < 4; i++) {
            const p = point(-24 + i * 5, 12, 3);
            ellipse(ctx, p[0], p[1], 3.4, 2.2, "#4a825f");
            ellipse(ctx, p[0] - 1, p[1] - 1.7, 1.5, 1.6, "#f6cd7f");
            ellipse(ctx, p[0] + 1.5, p[1] - 1.1, 1.2, 1.4, "#edb6a1");
        }
        placeTree(ctx, -18, 21, seed + 2, 0.64, 3);
    }

    function plan(ctx) {
        const b = bounds(-30, -26, 30, 26);
        const body = bounds(-24, -21, 24, 21);
        const pale = "rgba(97,203,215,0.20)";
        const cyan = "#51b7c7";
        slab(ctx, b, 0, pale, cyan);
        ctx.save();
        ctx.setLineDash([3, 3]);
        for (let u = -24; u <= 24; u += 8) worldLine(ctx, [[u, b.v0, 0], [u, b.v1, 0]], "#62bac980", 0.65);
        for (let v = -24; v <= 24; v += 8) worldLine(ctx, [[b.u0, v, 0], [b.u1, v, 0]], "#62bac980", 0.65);
        worldLine(ctx, [[body.u0, body.v0, 0], [body.u0, body.v0, 40],
            [body.u1, body.v0, 40]], cyan, 1);
        ctx.restore();
        block(ctx, body, 0, 40, { left: pale, right: "#6dbdd525", top: "#c3f1f140" }, cyan);
        for (const h of [12, 25]) {
            worldLine(ctx, [[body.u0, body.v1, h], [body.u1, body.v1, h], [body.u1, body.v0, h]], cyan, 0.8);
        }
        roof(ctx, body, 40, 55, { near: "#7cdae632", far: "#ccedf038", edge: cyan }, "#b8e9ed22");
        for (const side of ["left", "right"]) {
            facade(ctx, body, side, () => {
                for (const x of [-16, -4, 8]) {
                    ctx.strokeStyle = cyan;
                    ctx.lineWidth = 0.8;
                    ctx.strokeRect(x, 14, 7, 9);
                }
            });
        }
    }

    function drawTree(ctx, seed) {
        const round = variation(seed, 30, 3) > 0;
        const height = 25 + variation(seed, 31, 7);
        ellipse(ctx, 3, 1, 11, 4, "rgba(48,70,67,0.19)");
        line(ctx, [[0, 0], [0, -height * 0.48]], "#775840", 3.3);
        line(ctx, [[-0.7, -1], [-0.7, -height * 0.36]], "#b69469", 1.1);
        if (round) {
            ellipse(ctx, 1.7, -height * 0.54, 10.5, height * 0.32, "#477d5d", "#42694f");
            ellipse(ctx, -5, -height * 0.69, 7.5, height * 0.25, "#78a16b");
            ellipse(ctx, 4.5, -height * 0.78, 7.9, height * 0.25, "#588c64");
            ellipse(ctx, -0.3, -height * 0.84, 6.7, height * 0.23, "#91b576");
            ellipse(ctx, -3.5, -height * 0.89, 3.2, height * 0.11, "#acc786");
        } else {
            for (let i = 0; i < 3; i++) {
                const y = -height * (0.42 + i * 0.18);
                const w = 10 - i * 2.2;
                polygon(ctx, [[0, y - height * 0.28], [w, y + 3], [0, y + 6], [-w, y + 3]],
                    "#427960", "#38634f");
                polygon(ctx, [[0, y - height * 0.28], [0, y + 6], [-w, y + 3]], "#7ea46a");
            }
        }
    }

    const jackets = ["#c97050", "#437f83", "#b38d50", "#647e9c", "#618c69", "#866e9d"];
    const faces = ["#f4d3a4", "#dba476", "#ae795a", "#eed0b4"];
    const hairColors = ["#584735", "#72503c", "#c39159", "#324950"];

    function person(ctx, seed, pose, phase = 0) {
        ctx.save();
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        const tone = faces[variation(seed, 42, faces.length)];
        const jacket = jackets[variation(seed, 43, jackets.length)];
        const hair = hairColors[variation(seed, 44, hairColors.length)];
        const walking = pose === "walk";
        const stride = walking ? Math.sin(phase * 10) * 3 : 0;
        const bob = walking ? Math.abs(Math.sin(phase * 10)) : 0;
        ellipse(ctx, 1, 0, 7, 2.7, "rgba(36,58,61,0.24)");
        line(ctx, [[-2, -7 - bob], [-2.5 - stride, -1.5]], "#3c5668", 2.8);
        line(ctx, [[2, -7 - bob], [2.5 + stride, -1]], "#314b5c", 2.8);
        line(ctx, [[-3.7 - stride, -0.8], [-1.9 - stride, -0.8]], "#354653", 2.8);
        line(ctx, [[1.8 + stride, -0.3], [3.9 + stride, -0.3]], "#354653", 2.8);
        ctx.translate(0, -bob);
        polygon(ctx, [[-3.5, -16], [3.5, -16], [5, -9], [3.6, -6.4],
            [-3.6, -6.4], [-5, -9]], jacket, "#4c6770", 0.55);
        rect(ctx, -0.45, -15, 0.9, 8.3, "#f5e0bd9c");
        line(ctx, [[-3.4, -14.8], [-5.6, -11], [-5.6 + stride * 0.5, -8.9]], jacket, 2.8);
        ellipse(ctx, -5.6 + stride * 0.5, -8.8, 1.5, 1.6, tone);
        if (pose === "ask") {
            line(ctx, [[3.4, -14.8], [5.2, -15.9], [6.6, -20.3]], jacket, 2.8);
            ellipse(ctx, 6.7, -20.9, 1.5, 1.8, tone);
        } else {
            const handY = pose === "work" ? -11.3 : -8.8;
            line(ctx, [[3.4, -14.8], [5.7, -11.7], [6 - stride * 0.5, handY]], jacket, 2.8);
            ellipse(ctx, 6 - stride * 0.5, handY, 1.5, 1.6, tone);
        }
        ellipse(ctx, 0, -19, 4.7, 5.3, tone, "#765f51", 0.55);
        const headgear = variation(seed, 45, 4);
        if (headgear === 0) {
            ellipse(ctx, -0.3, -22.3, 4.9, 2.7, "#ecca7b", "#97784c", 0.6);
            line(ctx, [[-5.3, -21.3], [5.6, -21.3]], "#d6aa50", 1.9);
        } else if (headgear === 1) {
            ellipse(ctx, -0.5, -22, 4.6, 2.8, jacket, "#42656b", 0.5);
            line(ctx, [[-4.7, -20.8], [5.5, -20.8]], jacket, 1.8);
        } else {
            polygon(ctx, [[-4.6, -18.6], [-4.6, -22.1], [-2.6, -24],
                [1.8, -24.6], [4.4, -22], [4.7, -19.5], [0.6, -22.4], [-2.7, -20.9]], hair);
        }
        ellipse(ctx, -1.65, -19.3, 0.48, 0.65, "#37525a");
        ellipse(ctx, 1.75, -19.3, 0.48, 0.65, "#37525a");
        line(ctx, [[-0.8, -17.2], [0.8, -17.2]], "#a36c56", 0.55);
        if (pose === "work") {
            polygon(ctx, [[-5, -12], [3.4, -13], [4.6, -8.3], [-3.5, -7.7]],
                "#385c70", "#2e4957");
            polygon(ctx, [[-4.2, -11.4], [2.8, -12.2], [3.7, -9.1], [-3.2, -8.6]], "#b7d8ce");
        }
        ctx.restore();
    }

    const buildings = {
        hall, library: readingRoom, studio, lab, terminal, tower, workshop, site, park, plan, mill, greenhouse, signal,
    };

    window.CityArt = {
        building(ctx, kind, seed) {
            ctx.save();
            ctx.lineJoin = "round";
            ctx.lineCap = "round";
            const draw = buildings[kind];
            if (draw) draw(ctx, seed >>> 0);
            ctx.restore();
        },
        person, hoist,
        tree(ctx, seed) {
            ctx.save();
            ctx.lineJoin = "round";
            ctx.lineCap = "round";
            drawTree(ctx, seed >>> 0);
            ctx.restore();
        },
    };
})();
