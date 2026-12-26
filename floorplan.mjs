// A floor plan's SVG as filled polygons in the floor's metres, which is what replay.lax draws.
//
// It reads rect, line, polyline, polygon, circle, ellipse and path, their transforms, and fill and stroke from attributes,
// `style` and simple <style> rules (`.name`, `tag`, `#id`). A stroke becomes polygons too, because a stroke does not
// get thinner with distance. Text is left out: the rooms' names come from the zones.

const STEPS = 6;                                      // straight pieces of a quarter circle or a curve
/** The most groups of one colour that replay.lax can draw of a floor. */
export const MOST_GROUPS = 40;
export const MOST_POINTS = 12_000;
/** What one outline of the scene holds: the engine takes 16 KiB and 256 contours. */
const HOLDS = { polygons: 200, points: 900 };

const attributes = (text) => Object.fromEntries([...text.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map((m) => [m[1], m[2] ?? m[3]]));
const numbers = (text = "") => (text.match(/[-+]?(?:\d*\.\d+|\d+\.?)(?:e[-+]?\d+)?/gi) ?? []).map(Number);
const declarations = (text = "") => Object.fromEntries(text.split(";").map((one) => one.split(":").map((s) => s.trim())).filter(([k, v]) => k && v));
const NAMED = { black: "000000", white: "ffffff", red: "ff0000", green: "008000", blue: "0000ff", gray: "808080", grey: "808080", silver: "c0c0c0", yellow: "ffff00", orange: "ffa500", navy: "000080", teal: "008080", lightgray: "d3d3d3", lightgrey: "d3d3d3", darkgray: "a9a9a9", darkgrey: "a9a9a9" };

/** 0xRRGGBBAA, or 0 for nothing to draw. */
export function colour(text, opacity = 1) {
  if (!text || text === "none" || text === "transparent") return 0;
  let hex = NAMED[text.toLowerCase()] ?? /^#([0-9a-f]{3,8})$/i.exec(text)?.[1], alpha = opacity;
  const rgb = /^rgba?\(/i.test(text) ? numbers(text) : null;
  if (rgb?.length >= 3) { hex = rgb.slice(0, 3).map((n) => Math.round(Math.min(255, Math.max(0, n))).toString(16).padStart(2, "0")).join(""); alpha *= rgb[3] ?? 1; }
  if (!hex) return 0;
  if (hex.length === 3 || hex.length === 4) hex = [...hex].map((c) => c + c).join("");
  if (hex.length === 8) { alpha *= parseInt(hex.slice(6), 16) / 255; hex = hex.slice(0, 6); }
  if (hex.length !== 6) return 0;
  const a = Math.round(Math.min(1, Math.max(0, alpha)) * 255);
  return a === 0 ? 0 : parseInt(hex, 16) * 256 + a;
}

const times = (a, b) => [a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1], a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3], a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5]];
function transform(text = "") {
  let all = [1, 0, 0, 1, 0, 0];
  for (const [, what, inside] of text.matchAll(/(\w+)\s*\(([^)]*)\)/g)) {
    const n = numbers(inside), turn = (n[0] ?? 0) * Math.PI / 180, c = Math.cos(turn), s = Math.sin(turn);
    const one = what === "translate" ? [1, 0, 0, 1, n[0], n[1] ?? 0] : what === "scale" ? [n[0], 0, 0, n[1] ?? n[0], 0, 0] : what === "matrix" ? n
      : what === "rotate" ? times(times([1, 0, 0, 1, n[1] ?? 0, n[2] ?? 0], [c, s, -s, c, 0, 0]), [1, 0, 0, 1, -(n[1] ?? 0), -(n[2] ?? 0)])
        : what === "skewX" ? [1, 0, Math.tan(turn), 1, 0, 0] : what === "skewY" ? [1, Math.tan(turn), 0, 1, 0, 0] : [1, 0, 0, 1, 0, 0];
    all = times(all, one);
  }
  return all;
}

/** The outlines of a path's `d`, with its curves in straight pieces. */
export function outlines(d) {
  const all = [], parts = d.match(/[a-z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:e[-+]?\d+)?/gi) ?? [];
  let at = 0, how = "", x = 0, y = 0, fromX = 0, fromY = 0, handle = null, one = null;
  const next = () => Number(parts[at++]);
  const go = (nx, ny) => { one ??= start(x, y); one.points.push([nx, ny]); x = nx; y = ny; };
  const start = (sx, sy) => { const made = { points: [[sx, sy]], closed: false }; all.push(made); return made; };
  const curve = (points) => { const [a, b, c, e] = points.length === 4 ? points : [points[0], ...[0, 1].map((i) => points[i * 2 ? 2 : i ? 2 : 0].map((v, k) => v + 2 / 3 * (points[1][k] - v))), points[2]];
    for (let i = 1; i <= STEPS; i++) { const t = i / STEPS, u = 1 - t; go(...[0, 1].map((k) => u * u * u * a[k] + 3 * u * u * t * b[k] + 3 * u * t * t * c[k] + t * t * t * e[k])); } };
  while (at < parts.length) {
    if (/[a-z]/i.test(parts[at])) how = parts[at++]; else if (!how) break;
    const relative = how === how.toLowerCase(), dx = relative ? x : 0, dy = relative ? y : 0, what = how.toUpperCase(), before = at;
    const kept = handle; handle = null;
    if (what === "M") { x = next() + dx; y = next() + dy; fromX = x; fromY = y; one = start(x, y); how = relative ? "l" : "L"; }
    else if (what === "L") go(next() + dx, next() + dy);
    else if (what === "H") go(next() + dx, y);
    else if (what === "V") go(x, next() + dy);
    else if (what === "Z") { if (one) one.closed = true; one = null; x = fromX; y = fromY; how = ""; continue; }
    else if (what === "C" || what === "S") { const a = [x, y], b = what === "C" ? [next() + dx, next() + dy] : kept?.of === "C" ? [2 * x - kept.x, 2 * y - kept.y] : a, c = [next() + dx, next() + dy], e = [next() + dx, next() + dy]; curve([a, b, c, e]); handle = { of: "C", x: c[0], y: c[1] }; }
    else if (what === "Q" || what === "T") { const a = [x, y], b = what === "Q" ? [next() + dx, next() + dy] : kept?.of === "Q" ? [2 * x - kept.x, 2 * y - kept.y] : a, e = [next() + dx, next() + dy]; curve([a, b, e]); handle = { of: "Q", x: b[0], y: b[1] }; }
    else if (what === "A") { const [rx, ry, lean, large, sweep] = [next(), next(), next(), next(), next()], to = [next() + dx, next() + dy]; for (const p of arc([x, y], rx, ry, lean, large, sweep, to)) go(...p); }
    else break;
    if (at === before || at > parts.length) break;
  }
  return all.filter(({ points }) => points.length > 1 && points.flat().every(Number.isFinite));
}

function arc([x1, y1], rx, ry, lean, large, sweep, [x2, y2]) {
  rx = Math.abs(rx); ry = Math.abs(ry); if (!rx || !ry) return [[x2, y2]];
  const f = lean * Math.PI / 180, c = Math.cos(f), s = Math.sin(f), hx = (x1 - x2) / 2, hy = (y1 - y2) / 2, px = c * hx + s * hy, py = c * hy - s * hx;
  const grow = Math.sqrt(Math.max(1, (px / rx) ** 2 + (py / ry) ** 2)); rx *= grow; ry *= grow;
  const under = (rx * py) ** 2 + (ry * px) ** 2, k = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, under ? ((rx * ry) ** 2 - under) / under : 0));
  const qx = k * rx * py / ry, qy = -k * ry * px / rx, mx = c * qx - s * qy + (x1 + x2) / 2, my = s * qx + c * qy + (y1 + y2) / 2;
  const from = Math.atan2((py - qy) / ry, (px - qx) / rx); let way = Math.atan2((-py - qy) / ry, (-px - qx) / rx) - from;
  if (sweep && way < 0) way += 2 * Math.PI; if (!sweep && way > 0) way -= 2 * Math.PI;
  const steps = Math.max(1, Math.ceil(Math.abs(way) / (Math.PI / 2) * STEPS));
  return Array.from({ length: steps }, (_, i) => { const t = from + way * (i + 1) / steps, ex = rx * Math.cos(t), ey = ry * Math.sin(t); return [c * ex - s * ey + mx, s * ex + c * ey + my]; });
}

function shape(tag, a) {
  const n = (name, other = 0) => numbers(a[name])[0] ?? other, closed = (points) => [{ points, closed: true }];
  if (tag === "rect") { const x = n("x"), y = n("y"), w = n("width"), h = n("height"); return w > 0 && h > 0 ? closed([[x, y], [x + w, y], [x + w, y + h], [x, y + h]]) : []; }
  if (tag === "line") return [{ points: [[n("x1"), n("y1")], [n("x2"), n("y2")]], closed: false }];
  if (tag === "polyline" || tag === "polygon") { const v = numbers(a.points), points = []; for (let i = 0; i + 1 < v.length; i += 2) points.push([v[i], v[i + 1]]); return points.length > 1 ? [{ points, closed: tag === "polygon" }] : []; }
  if (tag === "circle" || tag === "ellipse") { const rx = tag === "circle" ? n("r") : n("rx"), ry = tag === "circle" ? rx : n("ry"); return rx > 0 && ry > 0 ? closed(Array.from({ length: STEPS * 4 }, (_, i) => { const t = i * Math.PI / (STEPS * 2); return [n("cx") + rx * Math.cos(t), n("cy") + ry * Math.sin(t)]; })) : []; }
  return tag === "path" ? outlines(a.d ?? "") : [];
}

/** A stroke's straight pieces, each a polygon; with dashes, one for each dash. */
function stroked({ points, closed }, width, dashes) {
  const all = [], half = width / 2, ring = closed ? [...points, points[0]] : points, turn = dashes.reduce((sum, one) => sum + one, 0);
  let along = 0;
  for (let i = 0; i + 1 < ring.length; i++) {
    const [ax, ay] = ring[i], [bx, by] = ring[i + 1], long = Math.hypot(bx - ax, by - ay); if (!(long > 0)) continue;
    const ux = (bx - ax) / long, uy = (by - ay) / long, piece = (from, to) => all.push([[ax + ux * from - uy * half, ay + uy * from + ux * half], [ax + ux * to - uy * half, ay + uy * to + ux * half], [ax + ux * to + uy * half, ay + uy * to - ux * half], [ax + ux * from + uy * half, ay + uy * from - ux * half]]);
    if (!(turn > 0)) { piece(points.length > 2 ? -half : 0, long + (points.length > 2 ? half : 0)); continue; }
    for (let at = 0; at < long;) {
      let into = (along + at) % turn, k = 0; while (into >= dashes[k] - 1e-9 && k < dashes.length - 1) into -= dashes[k++];
      const step = Math.max(1e-6, Math.min(dashes[k] - into, long - at)); if (k % 2 === 0) piece(at, at + step); at += step;
    }
    along += long;
  }
  return all;
}

const DRAWN = new Set(["rect", "line", "polyline", "polygon", "circle", "ellipse", "path"]);
const INHERITED = ["fill", "stroke", "stroke-width", "stroke-dasharray", "fill-opacity", "stroke-opacity"];

/** `{ groups: [{ colour, polygons }], left }`: what to draw in turn, and how many shapes did not fit.
 *  `floor` says how the drawing lies on the floor: `width` and `depth` in metres, and `scale`, its units for each metre. */
export function readPlan(svg, floor) {
  const text = svg.replace(/<!--[\s\S]*?-->/g, ""), root = /<svg\b([^>]*)>/i.exec(text);
  if (!root) throw new Error("this is not an SVG");
  const box = numbers(attributes(root[1]).viewBox), [vx, vy] = box.length === 4 ? box : [0, 0], scale = floor.scale ?? (box.length === 4 ? box[2] / floor.width : 10);
  if (!(scale > 0)) throw new Error("the floor's scale has to be above 0");
  const rules = [...text.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].flatMap(([, css]) => [...css.replace(/<!\[CDATA\[|\]\]>/g, "").replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^}]*)\}/g)])
    .flatMap(([, who, what]) => who.split(",").map((one) => ({ who: one.trim(), what: declarations(what) })));
  const weight = ({ who }) => (who[0] === "#" ? 2 : who[0] === "." ? 1 : 0);
  rules.sort((a, b) => weight(a) - weight(b));
  const looks = (tag, a, outer) => {
    const own = { ...outer }, classes = (a.class ?? "").split(/\s+/); delete own.display;
    for (const name of [...INHERITED, "display", "visibility"]) if (a[name] !== undefined) own[name] = a[name];
    own.opacity = Number(a.opacity ?? 1);
    let faded = own.opacity;
    for (const { who, what } of [...rules.filter(({ who }) => who === tag || (who[0] === "#" && who.slice(1) === a.id) || (who[0] === "." && classes.includes(who.slice(1)))), { what: declarations(a.style) }]) { Object.assign(own, what); if (what.opacity !== undefined) faded = Number(what.opacity); }
    own.through = (outer.through ?? 1) * faded; own.gone = outer.gone || own.display === "none" || own.visibility === "hidden"; return own;
  };
  const fills = [], strokes = new Map();
  let left = 0, spent = 0;
  const toFloor = (m, [x, y]) => [(m[0] * x + m[2] * y + m[4] - vx) / scale, floor.depth - (m[1] * x + m[3] * y + m[5] - vy) / scale];
  const keep = (list, polygons) => { const count = polygons.reduce((sum, one) => sum + one.length, 0); if (spent + count > MOST_POINTS) { left++; return; } spent += count; list.push(...polygons); };
  const stack = [{ m: [1, 0, 0, 1, 0, 0], look: looks("svg", attributes(root[1]), { fill: "#000000" }), skip: false }];
  for (const [, end, name, rest, single] of text.slice(root.index + root[0].length).matchAll(/<(\/?)([\w:]+)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g)) {
    const tag = name.toLowerCase();
    if (end) { if (stack.length > 1) stack.pop(); continue; }
    const outer = stack.at(-1), a = attributes(rest), look = looks(tag, a, outer.look), m = a.transform ? times(outer.m, transform(a.transform)) : outer.m;
    const skip = outer.skip || look.gone || ["defs", "clippath", "mask", "pattern", "symbol", "marker", "metadata"].includes(tag);
    if (!single) stack.push({ m, look, skip });
    if (skip || !DRAWN.has(tag)) continue;
    const parts = shape(tag, a), through = look.through ?? 1, fill = tag === "line" ? 0 : colour(look.fill, through * Number(look["fill-opacity"] ?? 1)), stroke = colour(look.stroke, through * Number(look["stroke-opacity"] ?? 1)), wide = numbers(look["stroke-width"] ?? "1")[0] ?? 1;
    if (fill && parts.some(({ points }) => points.length > 2)) {
      if (fills.at(-1)?.colour !== fill) fills.push({ colour: fill, polygons: [] });
      keep(fills.at(-1).polygons, parts.filter(({ points }) => points.length > 2).map(({ points }) => points.map((p) => toFloor(m, p))));
    }
    if (stroke && wide > 0) {
      if (!strokes.has(stroke)) strokes.set(stroke, { colour: stroke, polygons: [] });
      const dashes = numbers(look["stroke-dasharray"]), even = dashes.length % 2 ? [...dashes, ...dashes] : dashes;
      // A dash of a few centimetres is lost at any distance a floor is seen from, and costs as much as a wall.
      const seen = even.some((one) => one / scale >= 0.5) ? even : [];
      keep(strokes.get(stroke).polygons, parts.flatMap((one) => stroked(one, wide, seen)).map((p) => p.map((q) => toFloor(m, q))));
    }
  }
  const groups = [...fills, ...strokes.values()].flatMap(({ colour, polygons }) => {
    const parts = []; let points = Infinity;
    for (const one of polygons) {
      if (one.length > HOLDS.points) { left++; continue; }
      if (points + one.length > HOLDS.points || parts.at(-1).polygons.length === HOLDS.polygons) { parts.push({ colour, polygons: [] }); points = 0; }
      parts.at(-1).polygons.push(one); points += one.length;
    }
    return parts;
  });
  while (groups.length > MOST_GROUPS) { left += groups.splice(Math.floor(groups.length / 2), 1)[0].polygons.length; }
  return { groups, left };
}
