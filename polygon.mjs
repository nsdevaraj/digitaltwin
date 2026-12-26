// Polygons in SQL without DuckDB's spatial extension, which a page would have to fetch as well.
const number = (value) => { if (!Number.isFinite(value)) throw new TypeError("A corner is not a number"); return `(${value})`; };
const edges = (corners) => corners.map((from, at) => [from, corners[(at + 1) % corners.length]]);

/** The corners of `POLYGON((x y, …))`, without the first one again. */
export function corners(wkt) {
  const inside = /^\s*POLYGON\s*\(\s*\(([^()]*)\)\s*\)\s*$/i.exec(wkt)?.[1];
  const all = inside?.split(",").map((one) => one.trim().split(/\s+/).map(Number)) ?? [];
  if (all.length > 1 && all[0][0] === all.at(-1)[0] && all[0][1] === all.at(-1)[1]) all.pop();
  if (all.length < 3 || !all.every((one) => one.length === 2 && one.every(Number.isFinite))) throw new Error(`This is not a polygon without holes: ${String(wkt).slice(0, 60)}`);
  return all;
}
export function bounds(list) {
  const xs = list.map(([x]) => x), ys = list.map(([, y]) => y);
  return { left: Math.min(...xs), right: Math.max(...xs), low: Math.min(...ys), high: Math.max(...ys) };
}
/** Whether the place `x`, `y`, two SQL expressions, is in the polygon or on its edge, as ST_Intersects has it. */
export function within(list, x, y) {
  const odd = edges(list).filter(([a, b]) => a[1] !== b[1]).map(([a, b]) => `CASE WHEN (${number(a[1])} > ${y}) <> (${number(b[1])} > ${y}) AND ${x} < ${number((b[0] - a[0]) / (b[1] - a[1]))} * (${y} - ${number(a[1])}) + ${number(a[0])} THEN 1 ELSE 0 END`).join(" + ");
  const on = edges(list).map(([a, b]) => { const long = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1; return `(abs((${x} - ${number(a[0])}) * ${number((b[1] - a[1]) / long)} - (${y} - ${number(a[1])}) * ${number((b[0] - a[0]) / long)}) < 1e-6 AND ${x} BETWEEN ${number(Math.min(a[0], b[0]) - 1e-6)} AND ${number(Math.max(a[0], b[0]) + 1e-6)} AND ${y} BETWEEN ${number(Math.min(a[1], b[1]) - 1e-6)} AND ${number(Math.max(a[1], b[1]) + 1e-6)})`; }).join(" OR ");
  return `((${odd}) % 2 = 1 OR ${on})`;
}
/** Whether the straight way from x1, y1 to x2, y2 comes into the polygon anywhere. */
export function crosses(list, x1, y1, x2, y2) {
  const side = (a, b, x, y) => `(${number(b[0] - a[0])} * (${y} - ${number(a[1])}) - ${number(b[1] - a[1])} * (${x} - ${number(a[0])}))`;
  const way = ([x, y]) => `((${x2} - ${x1}) * (${number(y)} - ${y1}) - (${y2} - ${y1}) * (${number(x)} - ${x1}))`;
  return `(${within(list, x1, y1)} OR ${within(list, x2, y2)} OR ${edges(list).map(([a, b]) => `(${side(a, b, x1, y1)} * ${side(a, b, x2, y2)} < 0 AND ${way(a)} * ${way(b)} < 0)`).join(" OR ")})`;
}
