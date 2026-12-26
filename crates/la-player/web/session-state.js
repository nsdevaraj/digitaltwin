// Version changes whenever native replay semantics or the command grammar change.
export const SNAPSHOT_VERSION = 13;
export const SNAPSHOT_LIMITS = Object.freeze({ bytes: 2 * 1024 * 1024, commands: 100_000, replayMs: 30_000, touches: 32, side: 4096, speed: 16, gamepadButtons: 64, gamepadAxes: 16, reasonBytes: 512, frame: 16_777_216 });
// How much JSON one write of native data may hold. The engine refuses past the
// same three figures (`crates/la-data/src/json.rs`), counted the same way, so an
// author meets this refusal first and it never turns down what the engine takes.
// session-state.test.mjs compares the two.
export const NATIVE_JSON_LIMITS = Object.freeze({ bytes: 1024 * 1024, depth: 32, entries: 65_536 });
// JSON that does not become native data as it stands: a request or a response, a
// stored value, a composition batch. Each has a budget of its own as well.
const HOST_JSON_LIMITS = Object.freeze({ bytes: 2 * 1024 * 1024, depth: 64, entries: 100_000 });
const FORMAT = "littlea-native-replay";
const fail = (message) => { throw new Error(message); };
const mebibytes = (bytes) => `${bytes / (1024 * 1024)} MiB`;
const shape = (value, keys) => {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) fail("Invalid snapshot shape");
};
const finite = (value) => typeof value === "number" && Number.isFinite(value);
const unsigned = (value) => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
const boundedText = (value, bytes) => typeof value === "string" && value.length <= bytes &&
  new TextEncoder().encode(value).length <= bytes;
// A declared state-machine input is addressed by the name the scene authored.
const inputName = (value) => boundedText(value, 4096) && value.length > 0;
// What storage told a script: the question, how often it had been asked since the
// last command, and the answer or the code it was refused with (`data-storage.js`).
const storageAnswers = {
  granted: (value) => typeof value === "boolean",
  bytes: (value) => Number.isSafeInteger(value) && value >= 0,
  keys: (value) => Array.isArray(value) && value.every((key) => typeof key === "string"),
  read: (value) => typeof value === "string",
  write: (value) => value === null,
  remove: (value) => value === null,
  clear: (value) => value === null,
};
const storageAnswer = (method, key, turn, ok, value) =>
  Object.hasOwn(storageAnswers, method) && unsigned(turn) && typeof ok === "boolean" &&
  (["read", "write", "remove"].includes(method) ? inputName(key) : key === "") &&
  (ok ? storageAnswers[method](value) : ["limit", "conflict", "missing", "failed"].includes(value));
const effectCommand = (name, method, result, write, validate) =>
  Object.freeze({ name, method, result, write, since: 8, validate });

/**
 * Native world-effect commands in the snapshot grammar. `lax-session.js`
 * consumes the `method` and response policy too; its adapter is checked by the
 * language-seam gate until that C2-owned file can import this module directly.
 */
export const SESSION_EFFECT_COMMANDS = Object.freeze([
  effectCommand(
    "world3dModel", "world3d_model", "model", false,
    (args) => args.length === 2 && unsigned(args[0]) && boundedText(args[1], 128),
  ),
  effectCommand(
    "terrainUpdate", "terrain_update_json", "status", true,
    (args) => args.length === 3 && unsigned(args[0]) && unsigned(args[1]) &&
      boundedText(args[2], 64 * 1024),
  ),
  effectCommand(
    "terrainRead", "terrain_read", "value", false,
    (args) => args.length === 4 && args.every(unsigned),
  ),
  effectCommand(
    "particle3dEmit", "particle3d_emit", "status", true,
    (args) => args.length === 3 && args.every(unsigned),
  ),
  effectCommand(
    "particle3dControl", "particle3d_control", "status", true,
    (args) => args.length === 3 && args.every(unsigned),
  ),
  effectCommand(
    "particle3dRead", "particle3d_read", "value", false,
    (args) => args.length === 3 && args.every(unsigned),
  ),
  effectCommand(
    "particle3dSample", "particle3d_sample", "value", false,
    (args) => args.length === 4 && args.every(unsigned),
  ),
  effectCommand(
    "volumeUpdate", "volume_update_json", "status", true,
    (args) => args.length === 4 && args.slice(0, 3).every(unsigned) &&
      boundedText(args[3], 32768),
  ),
  effectCommand(
    "volumeRead", "volume_read", "value", false,
    (args) => args.length === 3 && args.every(unsigned),
  ),
  effectCommand(
    "volumeStageAsset", "volume_stage_asset_json", "receipt", false,
    (args) => args.length === 4 && unsigned(args[0]) && unsigned(args[1]) &&
      boundedText(args[2], 32768) && typeof args[3] === "string" &&
      /^(?:[a-f0-9]{64})?$/i.test(args[3]),
  ),
]);
const SESSION_EFFECT_COMMANDS_BY_NAME = new Map(
  SESSION_EFFECT_COMMANDS.map((command) => [command.name, command]),
);

export function sessionEffectCommand(name) {
  return SESSION_EFFECT_COMMANDS_BY_NAME.get(name);
}

/** A copy of `value` that shares nothing with it, refused unless it is plain, finite JSON within `limits`. */
export function detachJson(value, limits = HOST_JSON_LIMITS, what = "JSON") {
  let count = 0;
  const visit = (entry, depth) => {
    if (++count > limits.entries || depth > limits.depth) {
      fail(`${what} exceeds its structural limit of ${limits.depth} levels and ${limits.entries} values`);
    }
    if (entry === null || typeof entry === "string" || typeof entry === "boolean" || finite(entry)) return;
    if (!entry || typeof entry !== "object" ||
        (!Array.isArray(entry) && ![Object.prototype, null].includes(Object.getPrototypeOf(entry))) ||
        Object.getOwnPropertySymbols(entry).length) fail(`${what} must hold finite JSON values`);
    if (Array.isArray(entry) && (Object.keys(entry).length !== entry.length ||
        Object.keys(entry).some((key, index) => key !== String(index)))) fail(`${what} must hold dense arrays`);
    for (const child of Object.values(entry)) visit(child, depth + 1);
  };
  visit(value, 0);
  const raw = JSON.stringify(value);
  if (new TextEncoder().encode(raw).length > limits.bytes) fail(`${what} exceeds the ${mebibytes(limits.bytes)} limit`);
  return JSON.parse(raw);
}
export function dataCommand(path, value) {
  if (typeof path !== "string" || path.length > 4096) fail("Expected a bounded data path");
  return ["writeData", path, detachJson(value, NATIVE_JSON_LIMITS, "Native variable JSON")];
}
export function validateComponentNames(instance, member, allowEmpty = false) {
  for (const [name, value, empty] of [["instance", instance, false], ["member", member, allowEmpty]]) {
    if (typeof value !== "string" || (!empty && value.length === 0) ||
        new TextEncoder().encode(value).length > 4096) fail(`Expected a bounded component ${name}`);
  }
}
export function componentInputCommand(instance, input, value) {
  validateComponentNames(instance, input);
  const detached = dataCommand(instance, value);
  return ["writeComponentInput", instance, input, detached[2]];
}
// A composition batch in the engine's own JSON vocabulary (`compose.rs`). Only
// the shape is checked here; whether the named nodes exist, and whether the
// batch is possible, is the engine's call, made before it changes anything.
const composeFields = new Map([
  ["place", { required: ["child", "parent"], optional: ["index"] }],
  ["swap", { required: ["a", "b"], optional: [] }],
  ["remove", { required: ["child"], optional: [] }],
]);
export function composeCommand(operations) {
  if (!Array.isArray(operations)) fail("Expected an array of composition operations");
  let detached;
  try { detached = detachJson(operations); }
  catch (error) { fail(`Invalid composition operations: ${error.message}`); }
  for (const operation of detached) {
    const fields = operation && typeof operation === "object" && !Array.isArray(operation) &&
      typeof operation.op === "string" ? composeFields.get(operation.op) : undefined;
    const keys = fields && Object.keys(operation).filter((key) => key !== "op");
    if (!fields || keys.some((key) => !fields.required.includes(key) && !fields.optional.includes(key)) ||
        fields.required.some((key) => !Object.hasOwn(operation, key) ||
          typeof operation[key] !== "string" || !operation[key].length || !boundedText(operation[key], 4096)) ||
        (Object.hasOwn(operation, "index") && operation.index !== null && !unsigned(operation.index))) {
      fail("Invalid composition operation");
    }
  }
  return ["compose", detached];
}
export function validateCommand(command, maxTick) {
  if (!Array.isArray(command)) fail("Invalid snapshot command");
  const [name, ...args] = command;
  const effect = SESSION_EFFECT_COMMANDS_BY_NAME.get(name);
  if (effect) {
    if (!effect.validate(args)) fail("Invalid or unsupported snapshot command");
    return;
  }
  const valid = {
    play: () => args.length === 0,
    pause: () => args.length === 0,
    cancelDelayedActions: () => args.length === 0,
    resize: () => args.length === 2 && args.every((value) => Number.isInteger(value) && value >= 1 && value <= SNAPSHOT_LIMITS.side),
    setSpeed: () => args.length === 1 && finite(args[0]) && args[0] >= 0 && args[0] <= SNAPSHOT_LIMITS.speed,
    // A frame the engine's f32 playhead holds exactly, as an authored frame must be.
    seek: () => args.length === 1 && finite(args[0]) && args[0] >= 0 && args[0] <= SNAPSHOT_LIMITS.frame,
    setViewState: () => args.length === 1 && typeof args[0] === "string" &&
      new TextEncoder().encode(args[0]).length <= 4096,
    setTokenMode: () => args.length === 1 && typeof args[0] === "string" &&
      new TextEncoder().encode(args[0]).length <= 4096,
    setComponentViewState: () => {
      if (args.length !== 2) return false;
      validateComponentNames(args[0], args[1], true);
      return true;
    },
    writeComponentInput: () => args.length === 3 && Boolean(componentInputCommand(...args)),
    compose: () => args.length === 1 && Boolean(composeCommand(args[0])),
    semanticAction: () => args.length === 3 && Number.isInteger(args[0]) && args[0] >= 0 && args[0] <= 0xffffffff &&
      ["focus", "activate", "increment", "decrement", "value", "select", "dismiss",
        "scroll-up", "scroll-down", "scroll-left", "scroll-right"].includes(args[1]) && finite(args[2]),
    tick: () => {
      if (args.length !== 1) return false;
      if (!finite(args[0])) fail("Invalid or unsupported snapshot command: tick dt must be a finite number");
      if (args[0] < 0) fail(`Invalid or unsupported snapshot command: tick dt ${args[0]} is below the minimum of 0 seconds (inclusive)`);
      if (typeof maxTick !== "number" || Number.isNaN(maxTick)) return false;
      if (args[0] > maxTick) fail(`Invalid or unsupported snapshot command: tick dt ${args[0]} is above the maximum of ${maxTick} seconds (inclusive)`);
      return true;
    },
    setMuted: () => args.length === 1 && typeof args[0] === "boolean",
    setKey: () => args.length === 2 && Number.isInteger(args[0]) && args[0] >= 0 && args[0] <= 255 && typeof args[1] === "boolean",
    setPointer: () => args.length === 3 && finite(args[0]) && finite(args[1]) && typeof args[2] === "boolean",
    cancelPointer: () => args.length === 0,
    setGamepadButton: () => args.length === 2 && Number.isInteger(args[0]) && args[0] >= 0 && args[0] < SNAPSHOT_LIMITS.gamepadButtons && typeof args[1] === "boolean",
    setGamepadAxis: () => args.length === 2 && Number.isInteger(args[0]) && args[0] >= 0 && args[0] < SNAPSHOT_LIMITS.gamepadAxes && finite(args[1]) && args[1] >= -1 && args[1] <= 1,
    setTouch: () => args.length === 4 && Number.isInteger(args[0]) && args[0] >= 0 && args[0] <= 0x7fffffff &&
      args.slice(1, 3).every((value) => finite(value) && Math.abs(value) <= 3.4028234663852886e38) && typeof args[3] === "boolean",
    writeData: () => args.length === 2 && Boolean(dataCommand(...args)),
    setInput: () => args.length === 2 && inputName(args[0]) &&
      (typeof args[1] === "boolean" || finite(args[1]) || boundedText(args[1], 4096)),
    fireTrigger: () => args.length === 1 && inputName(args[0]),
    settle: () => args.length === 0,
    storage: () => args.length === 5 && storageAnswer(...args),
    globalSeed: () => args.length === 1 && typeof args[0] === "string" && new TextEncoder().encode(args[0]).length <= SNAPSHOT_LIMITS.bytes,
    globalState: () => args.length === 1 && typeof args[0] === "string" && new TextEncoder().encode(args[0]).length <= SNAPSHOT_LIMITS.bytes,
    call: () => args.length >= 1 && args.length <= 17 && typeof args[0] === "string" &&
      /^(?:[A-Za-z][A-Za-z0-9_]{0,127}|__la_ext_action_[A-Za-z0-9_]{1,100})$/.test(args[0]) &&
      !["main", "onFrame", "onEvent"].includes(args[0]) && args.slice(1).every(finite),
  };
  if (!Object.hasOwn(valid, name) || !valid[name]()) fail("Invalid or unsupported snapshot command");
}
export async function labRevision(bytes) {
  if (!globalThis.crypto?.subtle) fail("Native saves require Web Crypto SHA-256 (a secure context)");
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
export function parseSnapshot(raw, revision, maxTick) {
  if (typeof raw !== "string" || raw.length > SNAPSHOT_LIMITS.bytes ||
      new TextEncoder().encode(raw).length > SNAPSHOT_LIMITS.bytes) fail(`Snapshot exceeds the ${mebibytes(SNAPSHOT_LIMITS.bytes)} limit`);
  let value;
  try { value = JSON.parse(raw); } catch { fail("Snapshot is not valid JSON"); }
  shape(value, ["format", "version", "revision", "commands"]);
  if (value.format !== FORMAT || ![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, SNAPSHOT_VERSION].includes(value.version)) fail("Unsupported native snapshot version");
  if (typeof value.revision !== "string" || !/^[a-f0-9]{64}$/.test(value.revision)) fail("Invalid LAB revision");
  if (value.revision !== revision) fail("Snapshot belongs to a different LAB revision");
  if (!Array.isArray(value.commands) || value.commands.length > SNAPSHOT_LIMITS.commands) fail("Snapshot command limit exceeded");
  let playing = false;
  const touches = new Set();
  for (const command of value.commands) {
    validateCommand(command, maxTick);
    if (value.version === 1 && command[0] === "cancelDelayedActions") fail("Unsupported version 1 snapshot command");
    if (value.version < 3 && command[0] === "semanticAction") fail("Unsupported legacy snapshot semantic command");
    if (value.version < 4 && ["resize", "setSpeed"].includes(command[0])) fail("Unsupported legacy snapshot window/time command");
    if (["globalSeed", "globalState"].includes(command[0]) && value.version < 5) fail("Unsupported legacy snapshot global scope command");
    if (command[0] === "setViewState" && value.version < 6) fail("Unsupported legacy snapshot view-state command");
    if (["setComponentViewState", "writeComponentInput"].includes(command[0]) && value.version < 7) fail("Unsupported legacy snapshot component command");
    if (SESSION_EFFECT_COMMANDS_BY_NAME.has(command[0]) &&
        value.version < SESSION_EFFECT_COMMANDS_BY_NAME.get(command[0]).since) {
      fail("Unsupported legacy snapshot native effect command");
    }
    if (["setInput", "fireTrigger", "settle"].includes(command[0]) && value.version < 9) fail("Unsupported legacy snapshot declared-input or settle command");
    if (command[0] === "compose" && value.version < 10) fail("Unsupported legacy snapshot composition command");
    if (command[0] === "seek" && value.version < 11) fail("Unsupported legacy snapshot seek command");
    if (command[0] === "setTokenMode" && value.version < 12) fail("Unsupported legacy snapshot token-mode command");
    if (command[0] === "storage" && value.version < 13) fail("Unsupported legacy snapshot storage command");
    if (command[0] === "globalSeed" && command !== value.commands[0]) fail("Global seed must be the first snapshot command");
    if (command[0] === "globalState" && value.commands[0]?.[0] !== "globalSeed") fail("Global state requires an initial native seed");
    if (command[0] === "play") playing = true;
    if (command[0] === "pause") { playing = false; touches.clear(); }
    if (command[0] === "setTouch") {
      if (command[4]) touches.add(command[1]); else touches.delete(command[1]);
      if (touches.size > SNAPSHOT_LIMITS.touches) fail("Snapshot exceeds the 32-contact touch limit");
    }
    if (command[0] === "tick" && !playing) fail("Snapshot ticks require playback");
    if (command[0] === "settle" && playing) fail("Snapshot settles require a paused session");
  }
  return value;
}
export function createLedger(revision, maxTick, { onInvalidate } = {}) {
  let commands = [], size = 256, reason = null, reasonCode = null, invalidatedAtFrame = null;
  let tickCount = 0, truncated = false, reserved = 0, reservedBytes = 0;
  const limitMessage = "Native snapshot recording limit reached (100,000 commands / 2 MiB); restart to save again";
  const invalidate = (message, code = INVALIDATION_CODES.HOST_INVALIDATED) => {
    const first = reason === null;
    if (first) {
      reason = message;
      reasonCode = isValidInvalidationCode(code) ? code : INVALIDATION_CODES.HOST_INVALIDATED;
      invalidatedAtFrame = tickCount;
      if (reasonCode === INVALIDATION_CODES.LIMIT_EXCEEDED) truncated = true;
    }
    commands = [];
    if (first) onInvalidate?.(Object.freeze({ code: reasonCode, reason, frame: invalidatedAtFrame }));
  };
  return {
    invalidate,
    get reason() { return reason; },
    get reasonCode() { return reasonCode; },
    get invalidatedAtFrame() { return invalidatedAtFrame; },
    get invalidation() {
      return reason === null ? null : Object.freeze({ code: reasonCode, reason, frame: invalidatedAtFrame });
    },
    get tickCount() { return tickCount; },
    get truncated() { return truncated; },
    get commandCount() { return commands.length; },
    get byteSize() { return size; },
    reserve(command) {
      if (reason) fail(reason);
      validateCommand(command, maxTick);
      const raw = JSON.stringify(command);
      const charge = new TextEncoder().encode(raw).length + 1;
      if (commands.length + reserved >= SNAPSHOT_LIMITS.commands ||
          size + reservedBytes + charge > SNAPSHOT_LIMITS.bytes) fail(limitMessage);
      const detached = JSON.parse(raw);
      reserved++;
      reservedBytes += charge;
      let pending = true;
      const release = () => {
        if (!pending) return false;
        pending = false;
        reserved--;
        reservedBytes -= charge;
        return true;
      };
      return {
        commit() {
          if (!release()) fail("Native snapshot reservation is already finished");
          if (reason) fail(reason);
          commands.push(detached);
          size += charge;
        },
        cancel: release,
      };
    },
    record(command) {
      if (reason) return;
      size += new TextEncoder().encode(JSON.stringify(command)).length + 1;
      if (commands.length + reserved >= SNAPSHOT_LIMITS.commands || size + reservedBytes > SNAPSHOT_LIMITS.bytes) {
        invalidate(limitMessage, INVALIDATION_CODES.LIMIT_EXCEEDED);
      } else {
        commands.push(command);
        if (command[0] === "tick") tickCount++;
      }
    },
    snapshot() {
      if (reason) fail(reason);
      if (reserved) fail("Native snapshot has an unfinished operation");
      return JSON.stringify({ format: FORMAT, version: SNAPSHOT_VERSION, revision, commands });
    },
  };
}

/** One explicit local slot. Invalid/stale/conflicting data is never auto-deleted. */
export function createSessionStore(revision, maxTick, storage, key = `littlea-native-save-v1:${revision}`) {
  if (!/^[a-f0-9]{64}$/.test(revision) || typeof key !== "string" || !key.length || key.length > 4096) fail("Invalid native save identity");
  let baseline, writable = false;
  const access = (method, ...args) => {
    try { return storage[method](key, ...args) ?? null; }
    catch (error) { fail(`Could not ${method === "getItem" ? "read" : method === "setItem" ? "save" : "forget"} native save: ${error?.message || error}`); }
  };
  const inspect = () => {
    const raw = access("getItem");
    if (raw !== baseline) writable = false;
    baseline = raw;
    if (raw === null) return { kind: "empty" };
    try { parseSnapshot(raw, revision, maxTick); return { kind: "saved" }; }
    catch (error) { return { kind: "invalid", message: error.message }; }
  };
  const unchanged = () => {
    if (baseline === undefined) inspect();
    if (access("getItem") !== baseline) fail("Native save changed in another tab; inspect and load or forget it first");
  };
  return Object.freeze({
    key, inspect,
    load() {
      unchanged();
      if (baseline === null) fail("No native save to load");
      parseSnapshot(baseline, revision, maxTick);
      return baseline;
    },
    accept(raw) {
      unchanged();
      if (raw !== baseline) fail("Loaded native save no longer matches storage");
      parseSnapshot(raw, revision, maxTick);
      writable = true;
    },
    save(raw) {
      unchanged();
      parseSnapshot(raw, revision, maxTick);
      if (baseline !== null && !writable) fail("Load or explicitly forget the existing native save before replacing it");
      access("setItem", raw);
      baseline = raw;
      writable = true;
      return { kind: "saved" };
    },
    forget() {
      unchanged();
      access("removeItem");
      baseline = null;
      writable = false;
      return { kind: "empty" };
    },
  });
}

/** A save slot for a live session, using the frame bound its Player actually exports. */
export function storeForSession(session, storage, key) {
  const maxFrameSec = session.player?.hostClockLimits?.()?.maxFrameSec;
  if (!finite(maxFrameSec) || maxFrameSec < 0) fail("Invalid native session frame limit");
  return createSessionStore(session.revision, maxFrameSec, storage, key);
}

// Stable machine-readable codes for every replay revocation site (ADR-103 / ADR-113).
export const INVALIDATION_CODES = Object.freeze({
  IDENTITY_UNAVAILABLE: "identity_unavailable",
  LIMIT_EXCEEDED: "limit_exceeded",
  GLOBAL_CHECKPOINT_UNAVAILABLE: "global_checkpoint_unavailable",
  NATIVE_EFFECT_INVALID_RESPONSE: "native_effect_invalid_response",
  VIDEO_ASSETS: "video_assets",
  LIVE_STREAM: "live_stream",
  PEER_CAMERA: "peer_camera",
  LOCAL_CAMERA: "local_camera",
  SCRIPT_WORKER: "script_worker",
  SCRIPT_NET_FETCH: "script_net_fetch",
  SCRIPT_HOST_CALL: "script_host_call",
  GENERATED_AUDIO: "generated_audio",
  DIRECT_NATIVE_ACCESS: "direct_native_access",
  DIRECT_NATIVE_OPERATION: "direct_native_operation",
  DIRECT_NATIVE_WRITE: "direct_native_write",
  DOM_TEXT_EDITING: "dom_text_editing",
  LIVE_MULTIPLAYER: "live_multiplayer",
  HOST_INVALIDATED: "host_invalidated",
});
const INVALIDATION_CODE_SET = new Set(Object.values(INVALIDATION_CODES));
export const isValidInvalidationCode = (code) => typeof code === "string" && INVALIDATION_CODE_SET.has(code);
