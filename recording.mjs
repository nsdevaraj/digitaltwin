// A recording: its config.json, its floor plans and its Parquet, as the answers that replay.lax asks for.
//
// `read(path)` gives a file's bytes, from a server or from a folder that somebody opened, so nothing here knows which.
import { Bytes } from "./bytes.mjs";
import { corners } from "./polygon.mjs";
import { QUERIES } from "./queries.mjs";
import { readPlan } from "./floorplan.mjs";

export const COLOURS = ["#38BDF8", "#F472B6", "#FBBF24", "#34D399", "#A78BFA", "#FB923C", "#F87171", "#22D3EE", "#A3E635", "#E879F9"];
/** A part of a day stays well under the 1 MiB that a host call may answer with. */
const PART = 48_000;
/** So many fit into the one answer that names them all. */
const MOST_PEOPLE = 30_000;
/** How long somebody may be between two floors and still be the one who left the first, in seconds. */
const RIDE = 180;
/** Rows of one floor that follow each other within this are one way. */
const STEP = 5;

/** The columns that are asked for, where a recording has no rows of a kind. */
const NONE = {
  trajectories: "0::UINTEGER AS trajectory_id, 0::UINTEGER AS entity_id, 0 AS floor_id, now()::TIMESTAMP AS start_ts, now()::TIMESTAMP AS end_ts, []::UINTEGER[] AS dt_sec, []::FLOAT[] AS xs, []::FLOAT[] AS ys, 0::FLOAT AS min_x, 0::FLOAT AS max_x, 0::FLOAT AS min_y, 0::FLOAT AS max_y, now()::DATE AS event_date",
  stays: "now()::DATE AS event_date, 0::UINTEGER AS entity_id, 0::UTINYINT AS floor_id, 0::UINTEGER AS zone_id, '' AS zone_name, now()::TIMESTAMP AS start_ts, now()::TIMESTAMP AS end_ts, 0::UINTEGER AS duration_sec, 0::FLOAT AS x_m, 0::FLOAT AS y_m",
  entities: "0::UINTEGER AS entity_id, '' AS entity_code, 0::UTINYINT AS entity_type, '' AS role_or_category",
};

const json = (bytes) => JSON.parse(new TextDecoder().decode(bytes));
const list = (paths) => `[${paths.map((path) => `'${path.replaceAll("'", "''")}'`).join(", ")}]`;
/** A path of the config stays in the folder of the config. */
export function safe(path) {
  if (typeof path !== "string" || !path || path.startsWith("/") || /[\\:?#\0]/.test(path) || path.split("/").some((part) => part === ".." || part === "." || part === "")) throw new Error(`config.json names ${JSON.stringify(path)}, which is not a file beside it`);
  return path;
}

export function readConfig(bytes) {
  let config;
  try { config = json(bytes); } catch (error) { throw new Error(`config.json is not JSON: ${error.message}`); }
  if (config.version !== 1) throw new Error("config.json has to be version 1");
  const floors = config.floors;
  if (!Array.isArray(floors) || floors.length < 1 || floors.length > 6) throw new Error("config.json needs 1 to 6 floors");
  floors.forEach((floor, at) => {
    safe(floor.svg);
    if (!Number.isInteger(floor.id) || floor.id < 0 || floor.id > 255 || floors.findIndex(({ id }) => id === floor.id) !== at) throw new Error(`floors[${at}].id has to be a number of its own from 0 to 255`);
    for (const side of ["width", "depth"]) if (!(floor[side] > 0 && floor[side] <= 5000)) throw new Error(`floors[${at}].${side} has to be metres above 0`);
  });
  const rules = config.rules ?? {};
  return { name: String(config.name ?? "Recording"), floors, recording: safe(config.recording ?? "parquet/files.json"), live: config.live === undefined ? null : safe(config.live),
    rules: { restricted: rules.restricted ?? [], sensitive: { zones: rules.sensitive?.zones ?? [], minutes: rules.sensitive?.minutes ?? 20 }, near: rules.near > 0 ? Number(rules.near) : 2 } };
}

const VIEWS = [["v_trajectories", "trajectories", "hive_partitioning = true, "], ["v_stays", "stays", ""], ["v_zones", "zones", ""], ["v_entities", "entities", ""]];
const PEOPLE = "SELECT entity_id AS id, any_value(entity_code) AS code, any_value(entity_type)::INT AS type, any_value(role_or_category) AS role FROM v_entities GROUP BY entity_id ORDER BY entity_id";
const pause = (time) => new Promise((done) => setTimeout(done, time));

export async function openRecording({ read, engine }) {
  const config = readConfig(await read("config.json")), beside = config.recording.replace(/[^/]*$/, "");
  const run = (sql, values) => engine.run(sql, values), there = new Set();
  /** What a run that goes on said last: which files there are, and what is in none of them yet. */
  let told = null, files = json(await read(config.recording));

  /** Take up new files, and in one step with them what is in no file. Whoever asks next sees both or neither. */
  async function take(next, tail) {
    const paths = {};
    for (const [, kind] of VIEWS) {
      paths[kind] = (next[kind] ?? []).map((path) => safe(beside + path));
      // Where nobody walked, or nobody stayed, there is no file of that; without zones or people there is nothing to show.
      if (!paths[kind].length && !NONE[kind]) throw new Error(`${config.recording} names no Parquet of the ${kind}`);
    }
    await Promise.all(Object.values(paths).flat().filter((path) => !there.has(path)).map(async (path) => { await engine.addFile(path, await read(path)); there.add(path); }));
    for (const [kind, bytes] of Object.entries(tail ?? {})) {
      const name = `tail-${kind}.parquet`; await engine.addFile(name, bytes);
      try { await run(`CREATE OR REPLACE TABLE tail_${kind} AS SELECT * FROM read_parquet('${name}')`); } finally { await engine.dropFile(name); }
    }
    // Files of several runs of a camera lie beside each other; one that was made first may lack a column.
    for (const [view, kind, more] of VIEWS) {
      const kept = paths[kind].length ? `SELECT * FROM read_parquet(${list(paths[kind])}, ${more}union_by_name = true)` : `SELECT ${NONE[kind]} WHERE false`;
      await run(`CREATE OR REPLACE VIEW ${view} AS ${kept}${tail?.[kind] ? ` UNION ALL BY NAME SELECT * FROM tail_${kind}` : ""}`);
    }
    files = next;
  }
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  /** Hear what a run that goes on has to say. Answers whether there are other files than before. */
  async function hear() {
    if (!config.live || told?.over) return false;
    for (let tries = 0; ; tries++) {
      const state = json(await read(config.live));
      // It begins to make them when it is asked for the first time.
      if (!state.tail && !state.over && tries < 16) { await pause(250); continue; }
      if (state.number === told?.number) return false;
      try {
        const names = Object.entries(state.tail ?? {}), all = await Promise.all(names.map(([, name]) => read(safe(`live/${name}`)))), other = !same(state.files, files);
        const tail = Object.fromEntries(names.map(([kind], at) => [kind, all[at]]));
        if (other || !told || state.over) await take(state.files, tail); else await fresh(tail);
        told = state; return other;
      } catch (error) { if (tries > 3) throw error; }  // that one was too old, and a newer one is there
    }
  }
  /** Only the newest set is new, which its tables hold. The views read those by name. */
  async function fresh(tail) {
    for (const [kind, bytes] of Object.entries(tail)) { const name = `tail-${kind}.parquet`; await engine.addFile(name, bytes); try { await run(`CREATE OR REPLACE TABLE tail_${kind} AS SELECT * FROM read_parquet('${name}')`); } finally { await engine.dropFile(name); } }
  }
  if (config.live) await hear(); if (!told) await take(files);

  const dates = (await run("SELECT DISTINCT event_date::VARCHAR AS date FROM v_trajectories UNION SELECT DISTINCT event_date::VARCHAR FROM v_stays ORDER BY date")).map(({ date }) => date);
  let entities = await run(PEOPLE);
  // Numbers rise with each run of a camera, so the newest stay.
  if (entities.length > MOST_PEOPLE) { console.warn(`The recording has ${entities.length} people and things, and the newest ${MOST_PEOPLE} of them are shown`); entities = entities.slice(-MOST_PEOPLE); }
  const zones = (await run("SELECT zone_id AS id, any_value(floor_id)::INT AS floor, any_value(zone_name) AS name, any_value(zone_type) AS type, any_value(wkt_local) AS wkt FROM v_zones GROUP BY zone_id ORDER BY zone_id")).map(({ wkt, ...zone }) => ({ ...zone, corners: corners(wkt) }));
  const roles = [...new Set(entities.map(({ role }) => role))];
  const known = (all, what) => (id) => all.find((one) => one.id === id) ?? (() => { throw new Error(`There is no ${what} ${id}`); })();
  const site = { ...config, dates, entities, zones, roles, floor: known(config.floors, "floor"), zone: known(zones, "zone"), entity: known(entities, "entity"),
    at(id) { const zone = zones.find((one) => one.id === id); if (!zone) return undefined; const n = zone.corners.length; return { floor: zone.floor, x: zone.corners.reduce((sum, [x]) => sum + x, 0) / n, y: zone.corners.reduce((sum, [, y]) => sum + y, 0) / n }; } };
  const placeOf = new Map(entities.map(({ id }, at) => [id, at])), floorOf = new Map(config.floors.map(({ id }, at) => [id, at]));
  const dateOf = (now) => new Date(now * 1000).toISOString().slice(0, 10), role = (out, at) => out.text(roles[at]).u32((parseInt(COLOURS[at % COLOURS.length].slice(1), 16) * 256 + 255) >>> 0);
  const person = (out, one) => out.u32(one.id).text(one.code).u8(one.type).u8(Math.min(254, roles.indexOf(one.role)));
  /** Whoever came since the page was opened, at the end of the lists, so that every number stays whose it was. */
  async function meet() {
    for (const one of await run(PEOPLE)) {
      if (placeOf.has(one.id) || entities.length >= 65_000) continue;
      placeOf.set(one.id, entities.length); entities.push(one); if (!roles.includes(one.role)) roles.push(one.role);
    }
    const [{ n }] = await run("SELECT (SELECT count(*) FROM tail_trajectories) + (SELECT count(*) FROM tail_stays) AS n"), date = dateOf(told.now);
    if (n > 0 && (dates.length === 0 || date > dates.at(-1))) dates.push(date);
  }
  /** Rows of a day, or of what is in no file yet, that go on after a time. */
  const rowsOf = async (date, ways, stays, after = -1) => (await run(`SELECT entity_id AS id, floor_id::INT AS floor, (epoch(start_ts) - epoch(?::DATE))::DOUBLE AS start, dt_sec AS dt, xs, ys FROM ${ways} WHERE event_date = ?::DATE AND epoch(end_ts) - epoch(event_date) > ${after}
    UNION ALL SELECT entity_id, floor_id::INT, (epoch(start_ts) - epoch(?::DATE))::DOUBLE, [0, duration_sec]::UINTEGER[], [x_m, x_m]::FLOAT[], [y_m, y_m]::FLOAT[] FROM ${stays} WHERE event_date = ?::DATE AND epoch(end_ts) - epoch(event_date) > ${after} ORDER BY id, start, floor`, [date, date, date, date])).filter(({ id, floor }) => placeOf.has(id) && floorOf.has(floor));
  const key = (out, one) => out.f32(one.t).f32(one.x).f32(one.y).u8(floorOf.get(one.floor)).u8(one.end ? 1 : 0).u16(0);
  let others = false;

  const answers = {
    async site() {
      const out = new Bytes().text(config.name).u16(dates.length); for (const date of dates) out.text(date);
      out.u8(config.floors.length); for (const floor of config.floors) out.u8(floor.id).text(floor.name ?? `Floor ${floor.id}`).f32(floor.width).f32(floor.depth).f32(floor.height ?? 0);
      out.u8(Math.min(255, roles.length)); for (let at = 0; at < Math.min(255, roles.length); at++) role(out, at);
      out.u16(entities.length); for (const one of entities) person(out, one);
      const drawn = zones.filter(({ floor }) => floorOf.has(floor));
      out.u16(drawn.length); for (const zone of drawn) out.u32(zone.id).u8(floorOf.get(zone.floor)).text(zone.name).u8((config.rules.restricted.some((one) => one.zone === zone.id) ? 1 : 0) + (zone.type === "floor" ? 2 : 0)).points(zone.corners);
      return out.u8(told && !told.over ? 1 : 0).done();
    },
    async floor({ at }) {
      const floor = config.floors[at]; if (!floor) throw new Error(`There is no floor ${at}`);
      const { groups, left } = readPlan(new TextDecoder().decode(await read(floor.svg)), floor);
      if (left) console.warn(`${floor.svg}: ${left} shapes are not drawn, because the plan has more than a scene can turn`);
      const out = new Bytes().u16(groups.length); for (const group of groups) { out.u32(group.colour).u16(group.polygons.length); for (const one of group.polygons) out.points(one); }
      return out.done();
    },
    /** Each one's keys through a day: walking, staying and riding between floors, in one line. */
    async day({ date, part }) {
      const all = joinDay(await rowsOf(date, "v_trajectories", "v_stays"));
      const parts = [[]]; let size = 0;
      for (const one of all) { if (size && size + one.keys.length > PART) { parts.push([]); size = 0; } parts.at(-1).push(one); size += one.keys.length; }
      const here = parts[part] ?? []; let from = Infinity, until = 0;
      for (const { keys } of all) { from = Math.min(from, keys[0].t); until = Math.max(until, keys.at(-1).t); }
      const out = new Bytes().u16(parts.length).u16(part).f32(Number.isFinite(from) ? from : 0).f32(until).u16(here.length);
      for (const { id, keys } of here) { out.u16(placeOf.get(id)).u32(keys.length); for (const one of keys) key(out, one); }
      return out.done();
    },
    /** What happened after a time of a run that goes on, with who came and which day began since the scene heard last. It says how much of each list it has. */
    async live({ after, dates: days, people, roles: kinds }) {
      if (!told) throw new Error("Nothing goes on here"); others = await hear() || others; if (!told.over) await meet();
      const out = new Bytes().u8(told.over ? 1 : 0), date = dateOf(told.now), at = dates.indexOf(date), since = Number(after);
      const mine = told.now - Date.parse(`${date}T00:00:00Z`) / 1000;
      out.u16(at < 0 ? 0xffff : at).f32(mine);
      out.u16(Math.max(0, roles.length - kinds)); for (let i = kinds; i < roles.length; i++) role(out, i);
      out.u16(Math.max(0, dates.length - days)); for (const one of dates.slice(days)) out.text(one);
      // So many fit beside the ways; the rest come with the next answer.
      const came = entities.slice(people, people + 4000); out.u16(came.length); for (const one of came) person(out, one);
      const ways = told.over || others ? ["v_trajectories", "v_stays"] : ["tail_trajectories", "tail_stays"]; others = false;
      const all = at < 0 || !Number.isFinite(since) ? [] : joinDay(await rowsOf(date, ...ways, since)).map(({ id, keys }) => ({ id, from: keys.findIndex((one) => one.t > since), keys })).filter(({ id, from }) => from >= 0 && placeOf.get(id) < people + came.length);
      out.u16(all.length); for (const { id, from, keys } of all) { const next = keys.slice(from, from + 2000); out.u16(placeOf.get(id)).u8(from > 0 && !keys[from - 1].end ? 1 : 0).u32(next.length); for (const one of next) key(out, one); }
      return out.done();
    },
    async query({ name, ...given }) {
      if (!Object.hasOwn(QUERIES, name)) throw new Error(`There is no question ${JSON.stringify(name)}`);
      if (await hear()) others = true; if (told && !told.over) await meet();
      return table(await QUERIES[name]({ run, site }, given), site, floorOf);
    },
  };
  return { site, answers, run, isLive: () => Boolean(told && !told.over) };
}

/** `[{ id, keys: [{ t, x, y, floor, end }] }]`. `end` says that nobody knows where they were until the next key. */
export function joinDay(rows) {
  const all = []; let one = null;
  for (const row of rows) {
    if (one?.id !== row.id) all.push(one = { id: row.id, keys: [] });
    const last = one.keys.at(-1), wait = last ? row.start + row.dt[0] - last.t : 0;
    if (last && wait > (last.floor === row.floor ? STEP : RIDE)) last.end = true;
    row.dt.forEach((dt, at) => {
      const key = { t: row.start + dt, x: row.xs[at], y: row.ys[at], floor: row.floor, end: false }, before = one.keys.at(-1);
      if (before && key.t < before.t) return;                      // two rows that overlap: the first one holds
      if (before && !before.end && before.floor === key.floor && before.x === key.x && before.y === key.y && before.t === key.t) return;
      one.keys.push(key);
    });
  }
  for (const { keys } of all) if (keys.length) keys.at(-1).end = true;
  return all.filter(({ keys }) => keys.length);
}

export function table({ title, note = "", columns, rows, cells = { size: 0, all: [] } }, site, floorOf) {
  const out = new Bytes().text(title).text(note).u8(columns.length); for (const name of columns) out.text(name);
  out.u16(rows.length);
  for (const { cells: words, at = {} } of rows) {
    for (const word of words) out.text(word);
    const date = site.dates.indexOf(at.date);
    out.u16(date < 0 ? 0xffff : date).f32(at.time ?? -1).u8(floorOf.get(at.floor) ?? 255).f32(at.x ?? NaN).f32(at.y ?? NaN).u32(at.entity ?? 0);
  }
  const shown = cells.all.filter(([floor]) => floorOf.has(floor)).slice(0, 6000);
  out.f32(cells.size).u16(shown.length); for (const [floor, x, y, share] of shown) out.u8(floorOf.get(floor)).f32(x).f32(y).f32(share);
  return out.done();
}
