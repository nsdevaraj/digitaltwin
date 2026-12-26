// What can be asked of a recording: the twelve reports of ../twin_data/duckdb.sql, with the date, time, room, person or area that
// somebody pointed at in place of the ones written there.
//
// Each answers with { title, note?, columns, rows, cells? }. A row is { cells: [text], at? }, and `at` says where the scene goes
// when it is clicked: { date, time, floor, x, y, entity }. `cells` is a heat map: { size, all: [[floor, x, y, share]] },
// where a share under 0 is less than before.
import { bounds, crosses, within } from "./polygon.mjs";

const MOST = 60;
/** DuckDB unnests lists side by side only in a SELECT list, not in FROM. */
const KEYS = "LATERAL (SELECT UNNEST(t.dt_sec) AS dt, UNNEST(t.xs) AS x, UNNEST(t.ys) AS y) AS u";
const STEPS = `LATERAL (SELECT UNNEST(t.xs[:-2]) AS x1, UNNEST(t.ys[:-2]) AS y1, UNNEST(t.xs[2:]) AS x2, UNNEST(t.ys[2:]) AS y2) AS s`;
const secondsOf = (ts) => `(epoch(${ts}) - epoch(date_trunc('day', ${ts})))::DOUBLE`;
export const clock = (s) => { const n = Math.max(0, Math.round(s)); return [n / 3600, n / 60 % 60, n % 60].map((v) => String(Math.floor(v)).padStart(2, "0")).join(":"); };
export const day = (date) => { const d = new Date(`${date}T00:00:00Z`); return `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getUTCDay()]} ${d.getUTCDate()} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()]}`; };
/** Without the weekday, for a narrow column. */
const short = (date) => day(date).slice(4);
const minutes = (s) => (s < 90 ? `${Math.round(s)} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`);
const signed = (n, unit = "") => (n == null ? "new" : `${n > 0 ? "+" : ""}${n}${unit}`);
/** Values go in as parameters; only numbers that were checked here become part of the SQL. */
const whole = (value, what) => { if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${what} is missing`); return value; };

function heat(rows, size, value = "v") {
  const most = Math.max(...rows.map((row) => Math.abs(row[value])), 0);
  return { size, all: rows.map((row) => [row.floor_id, row.cx, row.cy, most ? row[value] / most : 0]) };
}

export const QUERIES = {
  /** 1A. Who came into a restricted zone without a role that may, or who came into any other. */
  async entered({ run, site }, { zone }) {
    const place = site.zone(whole(zone, "The zone")), rule = site.rules.restricted.find((one) => one.zone === place.id), box = bounds(place.corners);
    // A keyframe is kept only where a way turns, so each second between two is looked at, and those who only stay there have no way.
    const rows = await run(`WITH steps AS (
        SELECT t.event_date, t.entity_id, t.start_ts, s.* FROM v_trajectories t, LATERAL (SELECT UNNEST(t.dt_sec[:-2])::BIGINT AS d1, UNNEST(t.dt_sec[2:])::BIGINT AS d2, UNNEST(t.xs[:-2]) AS x1, UNNEST(t.xs[2:]) AS x2, UNNEST(t.ys[:-2]) AS y1, UNNEST(t.ys[2:]) AS y2) AS s
        WHERE t.floor_id = ${place.floor} AND t.max_x >= ${box.left} AND t.min_x <= ${box.right} AND t.max_y >= ${box.low} AND t.min_y <= ${box.high}),
      seconds AS (SELECT event_date, entity_id, start_ts + to_seconds(k) AS ts, x1 + (x2 - x1) * ((k - d1)::DOUBLE / greatest(d2 - d1, 1)) AS x, y1 + (y2 - y1) * ((k - d1)::DOUBLE / greatest(d2 - d1, 1)) AS y FROM steps, LATERAL (SELECT UNNEST(range(d1, d2 + 1)) AS k)
        WHERE greatest(x1, x2) >= ${box.left} AND least(x1, x2) <= ${box.right} AND greatest(y1, y2) >= ${box.low} AND least(y1, y2) <= ${box.high}),
      inside AS (SELECT * FROM seconds u WHERE ${within(place.corners, "u.x", "u.y")}
        UNION ALL SELECT s.event_date, s.entity_id, UNNEST([s.start_ts, s.end_ts]), s.x_m, s.y_m FROM v_stays s WHERE s.floor_id = ${place.floor} AND ${within(place.corners, "s.x_m", "s.y_m")})
      SELECT i.event_date::VARCHAR AS date, e.entity_id, e.entity_code, e.role_or_category AS role, ${secondsOf("min(i.ts)")} AS first, ${secondsOf("max(i.ts)")} AS last,
        arg_min(i.x, i.ts)::DOUBLE AS x, arg_min(i.y, i.ts)::DOUBLE AS y
      FROM inside i JOIN v_entities e USING (entity_id) ${rule ? `WHERE NOT list_contains([${rule.allow.map(() => "?").join(", ") || "''"}], e.role_or_category)` : ""}
      GROUP BY ALL ORDER BY date, first LIMIT ${MOST}`, rule ? rule.allow : []);
    return { title: rule ? `Not allowed in ${place.name}` : `Who came to ${place.name}`, note: rule ? `Allowed: ${rule.allow.join(", ")}` : "", columns: ["Day", "Who", "Role", "First", "Last"],
      rows: rows.map((r) => ({ cells: [short(r.date), r.entity_code, r.role, clock(r.first), clock(r.last)], at: { date: r.date, time: r.first, floor: place.floor, x: r.x, y: r.y, entity: r.entity_id } })) };
  },
  /** 1B. Who crossed the area that was drawn. */
  async area({ run }, { date, floor, corners }) {
    if (!Array.isArray(corners) || corners.length < 3 || corners.length > 24 || !corners.every((one) => Array.isArray(one) && one.length === 2)) throw new TypeError("An area has 3 to 24 corners");
    const box = bounds(corners);
    const rows = await run(`SELECT e.entity_id, e.entity_code, e.role_or_category AS role, ${secondsOf("t.start_ts")} AS first, ${secondsOf("t.end_ts")} AS last, any_value(s.x1)::DOUBLE AS x, any_value(s.y1)::DOUBLE AS y
      FROM v_trajectories t JOIN v_entities e USING (entity_id), ${STEPS}
      WHERE t.event_date = ?::DATE AND t.floor_id = ${whole(floor, "The floor")} AND t.max_x >= ${box.left} AND t.min_x <= ${box.right} AND t.max_y >= ${box.low} AND t.min_y <= ${box.high} AND ${crosses(corners, "s.x1", "s.y1", "s.x2", "s.y2")}
      GROUP BY t.trajectory_id, t.start_ts, t.end_ts, e.entity_id, e.entity_code, e.role_or_category ORDER BY t.start_ts LIMIT ${MOST}`, [date]);
    return { title: "Who crossed this area", note: day(date), columns: ["Who", "Role", "From", "Until"],
      rows: rows.map((r) => ({ cells: [r.entity_code, r.role, clock(r.first), clock(r.last)], at: { date, time: r.first, floor, x: r.x, y: r.y, entity: r.entity_id } })) };
  },
  /** 1C. Long stays in the sensitive zones, or in the one that was clicked. */
  async overstay({ run, site }, { zone }) {
    const zones = zone ? [site.zone(zone).id] : site.rules.sensitive.zones, limit = site.rules.sensitive.minutes;
    const rows = zones.length === 0 ? [] : await run(`SELECT s.event_date::VARCHAR AS date, e.entity_id, e.entity_code, e.role_or_category AS role, s.floor_id, s.zone_name, ${secondsOf("s.start_ts")} AS first, s.duration_sec::DOUBLE AS long, s.x_m::DOUBLE AS x, s.y_m::DOUBLE AS y
      FROM v_stays s JOIN v_entities e USING (entity_id) WHERE s.zone_id IN (${zones.map((one) => whole(one, "The zone")).join(", ")}) AND s.duration_sec > ? ORDER BY long DESC, date, first LIMIT ${MOST}`, [limit * 60]);
    return { title: zone ? `Long stays in ${site.zone(zone).name}` : "Long stays in sensitive rooms", note: `Over ${limit} minutes`, columns: ["Day", "Who", "Room", "From", "Stayed"],
      rows: rows.map((r) => ({ cells: [short(r.date), r.entity_code, r.zone_name, clock(r.first), minutes(r.long)], at: { date: r.date, time: r.first, floor: r.floor_id, x: r.x, y: r.y, entity: r.entity_id } })) };
  },
  /** 1D. Who came within 2 m of whom, in steps of ten seconds: of everybody on a floor, or of one person anywhere. */
  async near({ run, site }, { date, floor, entity }) {
    const far = site.rules.near, one = entity ? site.entity(entity) : null;
    const rows = await run(`WITH sampled AS (
        SELECT t.floor_id, t.entity_id, time_bucket(INTERVAL '10 seconds', t.start_ts + to_seconds(u.dt::BIGINT)) AS ts, avg(u.x) AS x, avg(u.y) AS y
        FROM v_trajectories t, ${KEYS} WHERE t.event_date = ?::DATE ${one ? "" : `AND t.floor_id = ${whole(floor, "The floor")}`} GROUP BY ALL)
      SELECT ${secondsOf("a.ts")} AS time, a.floor_id, ea.entity_id, ea.entity_code AS a, eb.entity_code AS b, sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2)::DOUBLE AS apart, ((a.x + b.x) / 2)::DOUBLE AS x, ((a.y + b.y) / 2)::DOUBLE AS y
      FROM sampled a JOIN sampled b ON a.floor_id = b.floor_id AND a.ts = b.ts AND ${one ? `a.entity_id = ${one.id} AND b.entity_id <> a.entity_id` : "a.entity_id < b.entity_id"} AND abs(a.x - b.x) <= ${far} AND abs(a.y - b.y) <= ${far}
      JOIN v_entities ea ON a.entity_id = ea.entity_id JOIN v_entities eb ON b.entity_id = eb.entity_id
      WHERE sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2) <= ${far} ORDER BY time, a, b LIMIT ${MOST}`, [date]);
    return { title: one ? `Who was near ${one.code}` : "Who came close to whom", note: `Within ${far} m, while walking, ${day(date)}`, columns: ["Time", "Who", "Near", "Apart"],
      rows: rows.map((r) => ({ cells: [clock(r.time), r.a, r.b, `${r.apart.toFixed(1)} m`], at: { date, time: r.time, floor: r.floor_id, x: r.x, y: r.y, entity: r.entity_id } })) };
  },
  /** 2A. Where people walk: each metre of each way, counted in cells of 2 m. */
  async traffic({ run, site }, { date }) {
    const rows = await run(`WITH steps AS (SELECT t.floor_id, t.entity_id, s.*, greatest(1, ceil(sqrt((s.x2 - s.x1) ** 2 + (s.y2 - s.y1) ** 2)))::INT AS n FROM v_trajectories t, ${STEPS} WHERE t.event_date = ?::DATE),
      dense AS (SELECT floor_id, entity_id, x1 + (x2 - x1) * (k::DOUBLE / n) AS x, y1 + (y2 - y1) * (k::DOUBLE / n) AS y FROM steps, LATERAL (SELECT UNNEST(range(0, n + 1)) AS k))
      SELECT floor_id, (floor(x / 2) * 2)::DOUBLE AS cx, (floor(y / 2) * 2)::DOUBLE AS cy, count(*)::DOUBLE AS hits, sqrt(count(*))::DOUBLE AS v, count(DISTINCT entity_id)::INT AS people FROM dense GROUP BY ALL ORDER BY hits DESC, floor_id, cx, cy`, [date]);
    return { title: "Where people walk", note: `${day(date)}, the busiest places first`, columns: ["Floor", "Place", "Passes", "People"], cells: heat(rows, 2),
      rows: rows.slice(0, MOST).map((r) => ({ cells: [site.floor(r.floor_id).name, `${r.cx + 1}, ${r.cy + 1} m`, String(r.hits), String(r.people)], at: { date, floor: r.floor_id, x: r.cx + 1, y: r.cy + 1 } })) };
  },
  /** 2B. Where people stay, weighted by how long. */
  async dwell({ run, site }, { date }) {
    const rows = await run(`SELECT floor_id, (floor(x_m / 2) * 2)::DOUBLE AS cx, (floor(y_m / 2) * 2)::DOUBLE AS cy, sum(duration_sec)::DOUBLE AS long, sqrt(sum(duration_sec))::DOUBLE AS v, count(DISTINCT entity_id)::INT AS people, any_value(zone_name) AS room
      FROM v_stays WHERE event_date = ?::DATE GROUP BY ALL ORDER BY long DESC, floor_id, cx, cy`, [date]);
    return { title: "Where people stay", note: day(date), columns: ["Floor", "Room", "Time", "People"], cells: heat(rows, 2),
      rows: rows.slice(0, MOST).map((r) => ({ cells: [site.floor(r.floor_id).name, r.room, minutes(r.long), String(r.people)], at: { date, floor: r.floor_id, x: r.cx + 1, y: r.cy + 1 } })) };
  },
  /** 2C. Where everybody is at the shown moment. */
  async now({ run, site }, { date, time }) {
    const when = `(?::DATE + to_seconds(?::DOUBLE))`;
    const rows = await run(`WITH q AS (SELECT ${when} AS ts), moving AS (
        SELECT t.entity_id, t.floor_id, 'walking' AS state, s.x1 + (s.x2 - s.x1) * (epoch(q.ts) - epoch(t.start_ts) - s.d1) / nullif(s.d2 - s.d1, 0) AS x, s.y1 + (s.y2 - s.y1) * (epoch(q.ts) - epoch(t.start_ts) - s.d1) / nullif(s.d2 - s.d1, 0) AS y
        FROM q, v_trajectories t, LATERAL (SELECT UNNEST(t.dt_sec[:-2])::DOUBLE AS d1, UNNEST(t.dt_sec[2:])::DOUBLE AS d2, UNNEST(t.xs[:-2]) AS x1, UNNEST(t.xs[2:]) AS x2, UNNEST(t.ys[:-2]) AS y1, UNNEST(t.ys[2:]) AS y2) AS s
        WHERE t.event_date = q.ts::DATE AND q.ts >= t.start_ts AND q.ts < t.end_ts AND epoch(q.ts) - epoch(t.start_ts) >= s.d1 AND epoch(q.ts) - epoch(t.start_ts) < s.d2),
      resting AS (SELECT s.entity_id, s.floor_id, s.zone_name AS state, s.x_m AS x, s.y_m AS y FROM v_stays s, q WHERE s.event_date = q.ts::DATE AND q.ts >= s.start_ts AND q.ts < s.end_ts)
      SELECT e.entity_id, e.entity_code, e.role_or_category AS role, p.floor_id, p.state, p.x::DOUBLE AS x, p.y::DOUBLE AS y FROM (SELECT * FROM moving UNION ALL SELECT * FROM resting) p JOIN v_entities e USING (entity_id) ORDER BY p.floor_id, e.entity_code LIMIT 400`, [date, time]);
    return { title: `Who is where at ${clock(time)}`, note: `${day(date)}: ${rows.length} on the floors`, columns: ["Who", "Role", "Floor", "Doing"],
      rows: rows.map((r) => ({ cells: [r.entity_code, r.role, site.floor(r.floor_id).name, r.state], at: { date, time, floor: r.floor_id, x: r.x, y: r.y, entity: r.entity_id } })) };
  },
  /** 2D. From which room to which: the most used, or those from the room that was clicked. */
  async flows({ run, site }, { zone }) {
    const from = zone ? site.zone(zone) : null;
    const rows = await run(`WITH visits AS (SELECT zone_id, zone_name, lead(zone_id) OVER w AS next_id, lead(zone_name) OVER w AS next FROM v_stays WINDOW w AS (PARTITION BY event_date, entity_id ORDER BY start_ts))
      SELECT zone_id, zone_name, next_id, next, count(*)::INT AS times FROM visits WHERE next IS NOT NULL AND zone_id <> next_id ${from ? `AND zone_id = ${from.id}` : ""} GROUP BY ALL ORDER BY times DESC, zone_id, next_id LIMIT ${from ? MOST : 20}`);
    return { title: from ? `Where people go from ${from.name}` : "From room to room", note: "All days", columns: from ? ["To", "Times"] : ["From", "To", "Times"],
      rows: rows.map((r) => ({ cells: from ? [r.next, String(r.times)] : [r.zone_name, r.next, String(r.times)], at: site.at(r.next_id) })) };
  },
  /** 3A. The first half of the days against the second, room by room. */
  async halves({ run, site }) {
    const middle = Math.floor(site.dates.length / 2);
    if (!middle) return { title: "First half against second", note: "This needs two days or more", columns: ["Room"], rows: [] };
    const second = site.dates[middle];
    const rows = await run(`SELECT zone_id, any_value(zone_name) AS room, (coalesce(sum(duration_sec) FILTER (event_date < ?::DATE), 0) / 3600)::DOUBLE AS a, (coalesce(sum(duration_sec) FILTER (event_date >= ?::DATE), 0) / 3600)::DOUBLE AS b,
        (100 * (coalesce(sum(duration_sec) FILTER (event_date >= ?::DATE), 0) - sum(duration_sec) FILTER (event_date < ?::DATE)) / nullif(sum(duration_sec) FILTER (event_date < ?::DATE), 0))::DOUBLE AS change
      FROM v_stays WHERE zone_id IS NOT NULL GROUP BY zone_id ORDER BY abs(change) DESC NULLS LAST, zone_id LIMIT ${MOST}`, Array(5).fill(second));
    return { title: "First half against second", note: `${day(site.dates[0])} to ${day(site.dates[middle - 1])}, then ${day(second)} to ${day(site.dates.at(-1))}`, columns: ["Room", "Before", "After", "Change"],
      rows: rows.map((r) => ({ cells: [r.room, `${r.a.toFixed(1)} h`, `${r.b.toFixed(1)} h`, signed(r.change == null ? null : Math.round(r.change), " %")], at: site.at(r.zone_id) })) };
  },
  /** 3B. Hour by hour, how many are active on a working day and at the weekend. */
  async hours({ run, site }, { floor }) {
    const on = site.floor(whole(floor, "The floor"));
    const rows = await run(`WITH hourly AS (SELECT event_date, dayofweek(event_date) IN (0, 6) AS weekend, hour(start_ts)::INT AS hour, count(DISTINCT entity_id) AS n FROM v_stays WHERE floor_id = ${on.id} GROUP BY ALL)
      SELECT hour, (avg(n) FILTER (NOT weekend))::DOUBLE AS week, (avg(n) FILTER (weekend))::DOUBLE AS rest FROM hourly GROUP BY hour ORDER BY hour`);
    const say = (n) => (n == null ? "–" : n.toFixed(1));
    return { title: `Hour by hour, ${on.name}`, note: "People who began a stay, on average", columns: ["Hour", "Weekday", "Weekend", "Lift"],
      rows: rows.map((r) => ({ cells: [`${String(r.hour).padStart(2, "0")}:00`, say(r.week), say(r.rest), r.week == null ? "–" : signed(Number((r.week - (r.rest ?? 0)).toFixed(1)))], at: { time: r.hour * 3600 } })) };
  },
  /** 3C. Midday against the morning, in cells of 4 m, on all floors. */
  async morning({ run, site }) {
    const rows = await run(`WITH cells AS (SELECT floor_id, (floor(x_m / 4) * 4)::DOUBLE AS cx, (floor(y_m / 4) * 4)::DOUBLE AS cy, any_value(zone_name) AS room,
          (coalesce(sum(duration_sec) FILTER (hour(start_ts) BETWEEN 9 AND 11), 0) / 60)::DOUBLE AS a, (coalesce(sum(duration_sec) FILTER (hour(start_ts) BETWEEN 12 AND 14), 0) / 60)::DOUBLE AS b
        FROM v_stays WHERE hour(start_ts) BETWEEN 9 AND 14 GROUP BY ALL)
      SELECT *, b - a AS change, sign(b - a) * sqrt(abs(b - a)) AS v FROM cells ORDER BY abs(change) DESC, floor_id, cx, cy`);
    return { title: "Midday against morning", note: "Orange: more at 12 to 15. Blue: more at 9 to 12. All days", columns: ["Floor", "Room", "Morning", "Midday"], cells: heat(rows, 4),
      rows: rows.slice(0, MOST).map((r) => ({ cells: [site.floor(r.floor_id).name, r.room, minutes(r.a * 60), minutes(r.b * 60)], at: { floor: r.floor_id, x: r.cx + 2, y: r.cy + 2 } })) };
  },
  /** 3D. How far each role walks a day against its own average, or how far one person did. */
  async distance({ run, site }, { entity }) {
    const one = entity ? site.entity(entity) : null;
    const rows = await run(`WITH walked AS (SELECT t.event_date, e.role_or_category AS role, t.entity_id, sum(sqrt((s.x2 - s.x1) ** 2 + (s.y2 - s.y1) ** 2)) AS far FROM v_trajectories t JOIN v_entities e USING (entity_id), ${STEPS} ${one ? `WHERE t.entity_id = ${one.id}` : ""} GROUP BY ALL),
      daily AS (SELECT event_date, role, count(DISTINCT entity_id)::INT AS people, avg(far) AS far FROM walked GROUP BY ALL)
      SELECT event_date::VARCHAR AS date, role, people, far::DOUBLE AS far, (100 * (far / nullif(avg(far) OVER (PARTITION BY role), 0) - 1))::DOUBLE AS off FROM daily ORDER BY role, event_date LIMIT 200`);
    return { title: one ? `How far ${one.code} walked` : "How far each role walks", note: "Against the average of all days", columns: one ? ["Day", "Walked", "Off average"] : ["Role", "Day", "Each", "Off average"],
      rows: rows.map((r) => { const rest = [`${(r.far / 1000).toFixed(2)} km`, signed(Math.round(r.off ?? 0), " %")]; return { cells: one ? [day(r.date), ...rest] : [r.role, short(r.date), ...rest], at: { date: r.date } }; }) };
  },
};
