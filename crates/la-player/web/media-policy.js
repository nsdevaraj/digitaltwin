// How one room's media scales (ADR-058, beyond the lobby's eight seats).
//
// The lobby's own limits (`lobby-protocol.js`) say how big a room's state is and
// how fast a client may ask; they do not say how a hundred cameras reach each
// other. This module holds that second decision, so a room of eight and a room
// of thirty-two differ here and nowhere else:
//
//   mesh      one direct connection to every other player, as today. Bounded by
//             `meshLimit`, because a mesh's cost per player grows with the room
//             and the lobby's signalling budget is fixed.
//   sfu       one upload to a managed relay, and reads from it for as many
//             players as the bandwidth budget allows. Cost per player stops
//             growing with the room past `fanout`.
//   broadcast one upload, no reads: the room's players each send and watch the
//             scene's own `stream=` clips instead of each other.
//
// A plan is derived from the room's capacity and policy together, so a room
// cannot be handed a mesh it would have to fan out of control: `mediaPlan`
// refuses a mesh whose peers would exceed `meshLimit` rather than capping it in
// silence, which is how a room ends up with a half-connected mesh nobody
// notices.

import { isLivePath, MAX_STREAM_PATH } from "./live-path.js";
import { LOBBY_LIMITS, capacity as seatCount, lobbyError, roomName } from "./lobby-protocol.js";

export const MEDIA_MODES = Object.freeze(["mesh", "sfu", "broadcast"]);

/** The ceilings a policy may not ask past, whatever a room is for. */
export const MEDIA_LIMITS = Object.freeze({
  /**
   * Most direct connections one player holds. The lobby's own room size less
   * itself: a mesh of every pair in a default room is what the signalling was
   * built for, and one seat more is a fan-out it was not.
   */
  meshPeers: LOBBY_LIMITS.players - 1,
  /** Most media sessions one player runs at once, its own upload included. */
  fanout: 32,
  /** Most simulcast layers a publisher may offer. */
  layers: 3,
  /** Most readers one relay path serves. */
  readsPerPath: 64,
  /** Most relay joins one client may ask for a minute. */
  joinsPerMinute: 120,
});

/** What a room sends when its owner names no policy at all: today's mesh. */
export const DEFAULT_MEDIA_POLICY = Object.freeze({
  mode: "mesh", meshLimit: MEDIA_LIMITS.meshPeers, fanout: LOBBY_LIMITS.players,
  simulcast: Object.freeze({ layers: Object.freeze([2_400, 600, 150]) }),
  relay: null,
  quota: Object.freeze({ publishers: 1, readsPerPath: MEDIA_LIMITS.readsPerPath, joinsPerMinute: 30 }),
});

const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const whole = (value, min, max, code) => {
  if (!Number.isInteger(value) || value < min || value > max) throw lobbyError(code);
  return value;
};

/** What the room's owner gave, or the default. Only `undefined` counts as absent. */
const given = (value, fallback) => (value === undefined ? fallback : value);

/**
 * Whether the lobby would take `value` as a room name, so this module's refusals
 * carry their own code rather than the protocol's.
 */
const isRoomName = (value) => {
  try {
    roomName(value);
    return true;
  } catch {
    return false;
  }
};

/** The bitrates of `n` simulcast layers, highest first, as a policy may name them. */
function layers(input) {
  if (input === undefined) return DEFAULT_MEDIA_POLICY.simulcast.layers;
  if (!record(input)) throw lobbyError("POLICY_SIMULCAST");
  const extra = Object.keys(input).filter((key) => key !== "layers");
  if (extra.length) throw lobbyError("POLICY_SIMULCAST");
  const list = input.layers;
  if (!Array.isArray(list) || list.length < 1 || list.length > MEDIA_LIMITS.layers) throw lobbyError("POLICY_SIMULCAST");
  if (list.some((kbps) => !Number.isInteger(kbps) || kbps < 30 || kbps > 20_000)) throw lobbyError("POLICY_SIMULCAST");
  // Descending, because a layer below the one above it is not a layer anyone
  // can fall back to: the controller only ever moves down the list.
  if (list.some((kbps, at) => at > 0 && kbps >= list[at - 1])) throw lobbyError("POLICY_SIMULCAST");
  return Object.freeze([...list]);
}

function relay(input) {
  // `null` is what a mesh policy carries once it has been through JSON, where an
  // absent field and a null one arrive as the same thing.
  if (input === undefined || input === null) return null;
  if (!record(input)) throw lobbyError("POLICY_RELAY");
  for (const key of Object.keys(input)) {
    if (!["server", "room", "tokenTtlMs"].includes(key)) throw lobbyError("POLICY_RELAY");
  }
  let url;
  try {
    url = new URL(input.server);
  } catch {
    throw lobbyError("POLICY_RELAY");
  }
  // The relay is reached over the same plain HTTP(S) a live grant uses; a scene
  // never names an address, the room's owner does.
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password
    || url.pathname !== "/" || url.search || url.hash) throw lobbyError("POLICY_RELAY");
  if (typeof input.room !== "string" || !isRoomName(input.room)) throw lobbyError("POLICY_RELAY");
  const ttl = input.tokenTtlMs === undefined ? 30_000 : whole(input.tokenTtlMs, 1_000, 3_600_000, "POLICY_RELAY");
  return Object.freeze({ server: url.origin, room: input.room, tokenTtlMs: ttl });
}

/**
 * Check the numbers a room and a deployment agree to hold each other to.
 * @param {{ publishers?: number, readsPerPath?: number, joinsPerMinute?: number }} [input]
 */
export function mediaQuota(input) {
  if (input === undefined) return DEFAULT_MEDIA_POLICY.quota;
  if (!record(input)) throw lobbyError("POLICY_QUOTA");
  const of = DEFAULT_MEDIA_POLICY.quota;
  for (const key of Object.keys(input)) if (Object.keys(of).includes(key)) continue; else throw lobbyError("POLICY_QUOTA");
  return Object.freeze({
    publishers: whole(given(input.publishers, of.publishers), 1, MEDIA_LIMITS.readsPerPath, "POLICY_QUOTA"),
    readsPerPath: whole(given(input.readsPerPath, of.readsPerPath), 1, MEDIA_LIMITS.readsPerPath, "POLICY_QUOTA"),
    joinsPerMinute: whole(given(input.joinsPerMinute, of.joinsPerMinute), 1, MEDIA_LIMITS.joinsPerMinute, "POLICY_QUOTA"),
  });
}

/**
 * Check a room owner's media policy and fill in what they left out.
 * @param {object} [input] `{ mode, meshLimit, fanout, simulcast, relay, quota }`
 * @returns {object} the frozen policy a plan is made from
 */
export function mediaPolicy(input = {}) {
  if (!record(input)) throw lobbyError("POLICY");
  for (const key of Object.keys(input)) {
    if (!["mode", "meshLimit", "fanout", "simulcast", "relay", "quota"].includes(key)) throw lobbyError("POLICY_FIELD");
  }
  const mode = given(input.mode, DEFAULT_MEDIA_POLICY.mode);
  if (!MEDIA_MODES.includes(mode)) throw lobbyError("POLICY_MODE");
  const policy = {
    mode,
    meshLimit: whole(given(input.meshLimit, DEFAULT_MEDIA_POLICY.meshLimit), 2, MEDIA_LIMITS.meshPeers, "POLICY_MESH"),
    fanout: whole(given(input.fanout, DEFAULT_MEDIA_POLICY.fanout), 1, MEDIA_LIMITS.fanout, "POLICY_FANOUT"),
    simulcast: Object.freeze({ layers: layers(input.simulcast) }),
    relay: relay(input.relay),
    quota: mediaQuota(input.quota),
  };
  // A relay is the whole point of the two scaled modes, so a room that asks for
  // one without saying where is refused here rather than at the first camera.
  if (mode !== "mesh" && !policy.relay) throw lobbyError("POLICY_RELAY");
  return Object.freeze(policy);
}

/**
 * The room's own media plan: what this player publishes, subscribes to, and how
 * many connections either may take. Derived, never authored, so the ceiling a
 * room was given cannot be outgrown by the players in it.
 * @param {object} options
 * @param {number} options.capacity seats in the room, as the lobby server reports
 * @param {object} options.policy a `mediaPolicy`
 */
export function mediaPlan({ capacity, policy } = {}) {
  // A plan is for a room of a known width, so an omitted count is refused here
  // rather than reach `seatCount` and be read as the lobby's own default.
  if (capacity === undefined) throw lobbyError("CAPACITY");
  // The seat bounds are the lobby's: one number says how wide a room may be, in
  // either language of this repo.
  seatCount(capacity);
  const of = policy ?? DEFAULT_MEDIA_POLICY;
  if (of.mode === "mesh" && capacity - 1 > of.meshLimit) throw lobbyError("MESH_LIMIT");
  // A mesh carries the whole room by definition; a relay carries what the
  // bandwidth budget pays for; a broadcast room reads nothing back.
  const peers = of.mode === "mesh" ? capacity - 1 : of.mode === "broadcast" ? 0 : Math.min(of.fanout, capacity - 1);
  return Object.freeze({
    mode: of.mode,
    transport: of.mode === "mesh" ? "mesh" : "relay",
    // Whether the room's players read each other back at all: a mesh and a relay
    // do, a broadcast room sends its camera and watches the scene's own streams.
    subscribes: of.mode !== "broadcast",
    seats: capacity,
    // Connections this player may hold at once, its own upload counted in.
    ceiling: peers + 1,
    meshLimit: of.meshLimit,
    fanout: peers,
    layers: of.simulcast.layers,
    relay: of.relay,
    quota: of.quota,
  });
}

/**
 * The relay path one seat publishes to. Namespaced under `live/` so the media
 * server's own path rule and the room's read tokens cover it, and derived from
 * the room name and seat alone, so two players reach the same path without
 * being told it.
 * @param {object} options
 * @param {string} options.room the lobby room name
 * @param {number} options.seat the player's 0-based seat in it
 */
export function relayPath({ room, seat } = {}) {
  const named = roomName(room);
  if (!Number.isInteger(seat) || seat < 0 || seat >= LOBBY_LIMITS.maxCapacity) throw lobbyError("SEAT");
  const path = `live/room-${named}/seat-${seat + 1}`;
  // The engine's own rule, checked here so a long room name is refused before a
  // host is handed a path its media server would reject.
  if (path.length > MAX_STREAM_PATH || !isLivePath(path)) throw lobbyError("RELAY_PATH");
  return path;
}

/**
 * The path a room's show is published to: its program, the one picture the
 * origin records (ADR-088). Beside the seats' relay paths under the room's own
 * `live/room-<name>/` prefix, and derived from the room name alone, so a
 * producer, a viewer page and the origin reach the same path without being
 * told it. LittleA Live's studio derives it in Rust
 * (`la_live_studio::publish::program_path`), and both run
 * `fixtures/program-paths.json`, so the two cannot drift.
 * @param {object} options
 * @param {string} options.room the lobby room name
 */
export function programPath({ room } = {}) {
  const path = `live/room-${roomName(room)}/program`;
  // The engine's own rule, as for a seat's relay path.
  if (path.length > MAX_STREAM_PATH || !isLivePath(path)) throw lobbyError("PROGRAM_PATH");
  return path;
}

/**
 * Whose media to read, in the order the room cares, capped at the plan's
 * `fanout`. Deterministic, so every player of one room with one roster agrees
 * on the same set without being told, and a room that fills up drops the same
 * tail for everyone rather than a different tail per player.
 * @param {object} options
 * @param {number[]} options.wanted seats whose media this player asked for
 * @param {number} options.fanout the plan's most reads at once
 * @param {(seat: number) => number} [options.rank] lower is read first
 */
export function pickReads({ wanted = [], fanout, rank } = {}) {
  const seats = [...new Set(wanted)].filter((seat) => Number.isInteger(seat) && seat >= 0);
  if (!Number.isInteger(fanout) || fanout < 0) throw lobbyError("POLICY_FANOUT");
  const order = rank ?? ((seat) => seat);
  const scored = seats.map((seat) => ({ seat, rank: order(seat) }));
  scored.sort((a, b) => a.rank - b.rank || a.seat - b.seat);
  return Object.freeze({
    reads: Object.freeze(scored.slice(0, fanout).map(({ seat }) => seat)),
    waiting: Object.freeze(scored.slice(fanout).map(({ seat }) => seat)),
  });
}
