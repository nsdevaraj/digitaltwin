export const LOBBY_LIMITS = Object.freeze({
  // `players` is a room's default seats. `maxCapacity` is the most any room may
  // hold; how a room of more than the default carries its media is a separate
  // question, answered by `media-policy.js` rather than here.
  players: 8, maxCapacity: 64,
  fields: 16, stringBytes: 64, snapshotBytes: 12_288, messageBytes: 16_384, queuedBytes: 65_536,
  rooms: 32, connections: 128, requestsPerSecond: 30, earlySignals: 64,
  requestMs: 5_000, idleMs: 30_000,
});

// Every state message is a complete snapshot that has to fit one message, so the
// budget a room's state may spend shrinks as it gets wider. Under the default
// eight seats this was 1536 bytes a slot, which is 12288 in all; the rest of a
// `messageBytes` message is the roster of ids and the envelope, and a room wider
// than this budget allows is refused at startup rather than at the first patch.
const SNAPSHOT_BUDGET = LOBBY_LIMITS.snapshotBytes;

// The most one seat's state can ever reach, whatever the room's width: the number
// a narrow room was always held to. Dividing the budget by the seats alone would
// hand a four-seat room a slot twice the size the protocol has ever carried.
const SLOT_CEILING = Math.floor(SNAPSHOT_BUDGET / LOBBY_LIMITS.players);

/** A room's seat count: the default unless its owner says otherwise. */
export function capacity(value = LOBBY_LIMITS.players) {
  if (!Number.isInteger(value) || value < 1 || value > LOBBY_LIMITS.maxCapacity) throw lobbyError("CAPACITY");
  return value;
}

export const lobbyError = (code, message = code) => Object.assign(new Error(message), { code });
export const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const name = (value) => typeof value === "string" && /^[a-zA-Z][a-zA-Z0-9_]{0,31}$/.test(value)
  && !["constructor", "prototype", "__proto__"].includes(value);
export function keys(value, allowed) {
  if (!record(value) || Object.keys(value).some((key) => !allowed.includes(key))) throw lobbyError("MALFORMED");
}
export function roomName(value) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,32}$/.test(value)) throw lobbyError("ROOM_NAME");
  return value;
}
export function validateValue(rule, value) {
  if (rule.type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value) || value < rule.min || value > rule.max) throw lobbyError("STATE_BOUNDS");
  } else if (rule.type === "boolean") {
    if (typeof value !== "boolean") throw lobbyError("STATE_TYPE");
  } else if (typeof value !== "string" || new TextEncoder().encode(value).length > rule.maxBytes) {
    throw lobbyError("STATE_BOUNDS");
  }
  return value;
}
/** The most bytes one seat's state can reach, a string counted at its widest. */
export function worstSlotBytes(schema) {
  return Object.entries(schema).reduce((sum, [key, rule]) =>
    sum + key.length + 4 + (rule.type === "string" ? 2 + rule.maxBytes * 6 : 24), 2);
}
export function validateSchema(input, seats = LOBBY_LIMITS.players) {
  if (!record(input) || !Object.keys(input).length || Object.keys(input).length > LOBBY_LIMITS.fields) throw lobbyError("SCHEMA");
  const schema = {};
  for (const key of Object.keys(input).sort()) {
    if (!name(key)) throw lobbyError("SCHEMA");
    const rule = input[key];
    keys(rule, ["type", "min", "max", "maxBytes", "default"]);
    if (!["number", "boolean", "string"].includes(rule.type)) throw lobbyError("SCHEMA");
    if (rule.type === "number" && (!Number.isFinite(rule.min) || !Number.isFinite(rule.max)
      || rule.min > rule.max || Math.abs(rule.min) > 1e9 || Math.abs(rule.max) > 1e9)) throw lobbyError("SCHEMA");
    if (rule.type === "string" && (!Number.isInteger(rule.maxBytes) || rule.maxBytes < 1 || rule.maxBytes > LOBBY_LIMITS.stringBytes)) throw lobbyError("SCHEMA");
    schema[key] = Object.freeze(rule.type === "number"
      ? { type: rule.type, min: rule.min, max: rule.max, default: rule.default }
      : rule.type === "string" ? { type: rule.type, maxBytes: rule.maxBytes, default: rule.default }
        : { type: rule.type, default: rule.default });
    validateValue(schema[key], rule.default);
  }
  // Every seat rides in every snapshot, so the budget a room can hold shrinks as
  // it gets wider. At the default eight seats this is the old 1536 bytes a slot,
  // and no room, however narrow, gets a wider one than that.
  const slot = worstSlotBytes(schema);
  if (slot > SLOT_CEILING || capacity(seats) * slot > SNAPSHOT_BUDGET) throw lobbyError("SCHEMA_SIZE");
  return Object.freeze(schema);
}
export function values(schema, input, complete = false) {
  keys(input, Object.keys(schema));
  if (!Object.keys(input).length || (complete && Object.keys(input).length !== Object.keys(schema).length)) throw lobbyError("STATE_FIELDS");
  return Object.fromEntries(Object.entries(input).map(([key, value]) => [key, validateValue(schema[key], value)]));
}
export const initialState = (schema) => Object.fromEntries(Object.entries(schema).map(([key, rule]) => [key, rule.default]));
export function encode(message) {
  const text = JSON.stringify(message);
  if (new TextEncoder().encode(text).length > LOBBY_LIMITS.messageBytes) throw lobbyError("MESSAGE_SIZE");
  return text;
}
export function decode(text) {
  if (typeof text !== "string" || new TextEncoder().encode(text).length > LOBBY_LIMITS.messageBytes) throw lobbyError("MESSAGE_SIZE");
  let value;
  try { value = JSON.parse(text); } catch { throw lobbyError("MALFORMED"); }
  if (!record(value)) throw lobbyError("MALFORMED");
  return value;
}
