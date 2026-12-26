// DOM-free LittleScript ABI host, shared by browser embedding surfaces.
// Rendering, input listeners and scene-event draining belong to the caller.
import { compileMeteredScript, scriptFunctionTypes, FUEL, START, SCRIPT_MEMORY_PAGES } from "./script-meter.js";
import { jointControlImports } from "./joint-controls.js";
import { worldEffectsImports } from "./world-effects-host.js";
import { createScriptWorkers } from "./script-workers.js";
import { createHostBridge, HOST_BRIDGE_LIMITS } from "./host-bridge.js";
import { fetchBounded } from "./network.js";
import {
  LA_ABI_VERSION,
  LA_IMPORTS,
  LA_PURE_IMPORTS,
  LA_SCENE_READ,
  laImportContract,
} from "./script-contract.generated.js";

const MAX_SCENE_READ_ENTRIES = LA_SCENE_READ.maxEntries;
const MAX_SCENE_READ_BYTES = LA_SCENE_READ.maxBytes;
// The snapshot payload schema la-script serializes (scene_read.rs). A
// snapshot from an older Player lacks the work schedule below, so it is
// refused rather than charged with a formula of this host's own.
const SCENE_READ_VERSION = LA_SCENE_READ.version;
// The pure-read charge schedule la-script serializes with every snapshot
// (`la_script::scene_read::WORK`). A pure extension runs inside an engine
// borrow, so this shim cannot ask the Player for these numbers the way
// storage, menu and net do; it applies the schedule instead, and a change to
// the charges reaches both hosts without a second copy here (CQ72).
const SCENE_READ_WORK_FIELDS = LA_SCENE_READ.workFields;
const sceneEncoder = new TextEncoder();
const sceneDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const SCENE_READ_IMPORTS = new Set(LA_SCENE_READ.imports);

export function sceneReadSnapshot(payload) {
  const invalid = () => { throw new Error("Invalid pure scene-read snapshot"); };
  if (!payload || payload.version !== SCENE_READ_VERSION) invalid();
  const work = payload.work;
  if (!work || typeof work !== "object" ||
      !SCENE_READ_WORK_FIELDS.every(field => Number.isSafeInteger(work[field]) && work[field] >= 0)) {
    invalid();
  }
  const booleansInput = payload.booleans === undefined ? [] : payload.booleans;
  const groups = [payload.nodes, payload.numbers, payload.strings, booleansInput, payload.texts];
  if (groups.some(group => !Array.isArray(group)) ||
      groups.reduce((count, group) => count + group.length, 0) > MAX_SCENE_READ_ENTRIES) invalid();
  let size = 0;
  const reserve = bytes => {
    size += bytes;
    if (size > MAX_SCENE_READ_BYTES) invalid();
  };
  const stringSize = value => {
    if (typeof value !== "string" || value.length > MAX_SCENE_READ_BYTES) invalid();
    return sceneEncoder.encode(value).length;
  };
  const handleValid = handle => Number.isInteger(handle) && handle >= 0 && handle <= 0xffffffff;
  const insert = (map, key, value) => {
    if (map.has(key)) invalid();
    map.set(key, value);
  };
  const nodes = new Map(), names = new Map(), numbers = new Map();
  const strings = new Map(), booleans = new Map(), texts = new Map();
  for (const entry of payload.nodes) {
    if (!Array.isArray(entry) || entry.length !== 4) invalid();
    const [handle, name, x, y] = entry;
    if (!handleValid(handle) || !Number.isFinite(x) || !Number.isFinite(y) ||
        !Number.isFinite(Math.fround(x)) || !Number.isFinite(Math.fround(y))) invalid();
    const nameBytes = stringSize(name);
    reserve(nameBytes * 2 + 64);
    insert(nodes, handle, [name, Math.fround(x), Math.fround(y), nameBytes]);
    if (name !== "") insert(names, name, handle);
  }
  for (const entry of payload.numbers) {
    if (!Array.isArray(entry) || entry.length !== 2 || !Number.isFinite(entry[1])) invalid();
    reserve(stringSize(entry[0]) + 32);
    insert(numbers, entry[0], entry[1]);
  }
  for (const entry of payload.strings) {
    if (!Array.isArray(entry) || entry.length !== 2) invalid();
    reserve(stringSize(entry[0]) + stringSize(entry[1]) + 48);
    insert(strings, entry[0], entry[1]);
  }
  for (const entry of booleansInput) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[1] !== "boolean") invalid();
    reserve(stringSize(entry[0]) + 16);
    insert(booleans, entry[0], entry[1]);
  }
  for (const entry of payload.texts) {
    if (!Array.isArray(entry) || entry.length !== 2 || !handleValid(entry[0])) invalid();
    reserve(stringSize(entry[1]) + 32);
    insert(texts, entry[0], sceneEncoder.encode(entry[1]));
  }
  const read = (memory, ptr, length) => {
    if (!Number.isInteger(length) || length < 0 || length > MAX_SCENE_READ_BYTES ||
        !memory || (ptr >>> 0) + length > memory.buffer.byteLength) return null;
    try { return sceneDecoder.decode(new Uint8Array(memory.buffer, ptr >>> 0, length)); }
    catch { return null; }
  };
  return (name, args, memory, charge) => {
    switch (name) {
      case "getX": charge(work.position); return nodes.get(args[0] >>> 0)?.[1] ?? 0;
      case "getY": charge(work.position); return nodes.get(args[0] >>> 0)?.[2] ?? 0;
      case "getSpriteByName":
        charge(work.nameBase + Math.min(args[1] >>> 0, work.nameMaxBytes) * work.namePerByte);
        return names.get(read(memory, args[0], args[1])) ?? 0xffffffff;
      case "getPart": {
        const parent = nodes.get(args[0] >>> 0);
        charge(work.partBase +
          ((parent?.[3] ?? 0) + Math.min(args[2] >>> 0, work.partMaxBytes)) * work.partPerByte);
        const scope = parent?.[0];
        const part = read(memory, args[1], args[2]);
        return scope && part !== null ? (names.get(`${scope}/${part}`) ?? 0xffffffff) : 0xffffffff;
      }
      case "dataNumber": {
        charge(work.dataBase + Math.min(args[1] >>> 0, work.dataPathMaxBytes) * work.dataPathPerByte);
        if (args[1] < 0 || args[1] > 256) return NaN;
        return numbers.get(read(memory, args[0], args[1])) ?? NaN;
      }
      case "dataBoolean": {
        charge(work.dataBase + Math.min(args[1] >>> 0, work.dataPathMaxBytes) * work.dataPathPerByte);
        if (args[1] < 0 || args[1] > 256) return -1;
        const value = booleans.get(read(memory, args[0], args[1]));
        return value === undefined ? -1 : Number(value);
      }
      case "dataStringEquals": {
        charge(work.dataBase +
          Math.min(args[1] >>> 0, work.dataPathMaxBytes) * work.dataPathPerByte +
          Math.min(args[3] >>> 0, work.dataValueMaxBytes) * work.dataValuePerByte);
        if (args[1] < 0 || args[1] > 256 || args[3] < 0 || args[3] > 65536) return 0;
        const key = read(memory, args[0], args[1]);
        const expected = read(memory, args[2], args[3]);
        return key !== null && expected !== null && strings.get(key) === expected ? 1 : 0;
      }
      case "getText": {
        const [handle, pointer, capacity] = args;
        charge(work.textBase);
        if (capacity < 0 || capacity > MAX_SCENE_READ_BYTES) return 0;
        const bytes = texts.get(handle >>> 0);
        const copied = Math.min(capacity, bytes?.length ?? 0);
        if (copied > 0) charge(copied * work.textPerByte);
        if (!memory) return 0;
        if (!bytes) return 0;
        let length = Math.min(capacity, bytes.length);
        while (length > 0 && length < bytes.length && (bytes[length] & 0xc0) === 0x80) length--;
        if ((pointer >>> 0) + length > memory.buffer.byteLength) return 0;
        new Uint8Array(memory.buffer, pointer >>> 0, length).set(bytes.subarray(0, length));
        return length;
      }
      default: throw new Error(`Pure LittleScript extension cannot call la.${name}`);
    }
  };
}

// Browser instruction-checkpoint budgets, one per phase (shared by every
// export that phase runs). Not Wasmtime fuel: native hosts refuel
// la_script::DEFAULT_FUEL_PER_CALL (1e9) per entry point and charge nothing for
// nop/drop/block/loop/unreachable/return. See the guide's "Execution budgets".
export const DEFAULT_SCRIPT_BUDGETS = Object.freeze({
  setup: 1_000_000, frame: 1_000_000, guard: 100_000, action: 1_000_000,
  deferredCalls: 1_000,
});
// What every host that plays a scene gives its script: a session, `<little-a>` and React's
// `<Scene>`. A scene's script builds its state and may run the collector in one phase.
export const GAME_SCRIPT_BUDGETS = Object.freeze({ setup: 8_000_000, frame: 8_000_000, action: 8_000_000 });

// The request and menu limits la_script::net and la_script::menu enforce
// natively, as data the host below reads. crates/la-script/tests/
// net_web_bridge.rs and menu_web_bridge.rs compare each row with the Rust
// constant. NET_METHODS is the NetMethod code table: index = code.
export const NET_LIMITS = Object.freeze({
  maxUrlBytes: 4096, maxBodyBytes: 262_144, maxResponseBytes: 1_048_576, maxRequests: 8,
});
export const NET_METHODS = Object.freeze(["GET", "POST", "PUT", "PATCH", "DELETE"]);
export const MENU_LIMITS = Object.freeze({ maxCaptionBytes: 512, maxItems: 15 });
export const ACTION_PREFIX = "__la_ext_action_";
// The motion work one outermost phase buys, refuelled by `_run`. It must equal
// la-physics3d's MAX_ADVANCE_WORK, the ceiling the native seam prices an
// advance against (D03-07); script-host-guard.test.mjs holds the two together.
export const MOTION_FUEL = 600_000_000;
// Imports whose first argument StageApplier resolves through createSprite's table.
const SPRITE_HANDLE_IMPORTS = new Set([
  "setX", "setY", "setScale", "setRotation", "setAlpha", "setVisible", "setFill", "setText", "tweenTo", "getX", "getY",
]);

// The la.storage*, la.audioSpectrum*, la.menu*, la.net* and la.hostCall*
// status codes are
// la-script's enums, which the Player built with this host hands over once per
// script, so no code is restated here (CQ72). A stale Player without them
// fails at the first status a script would see.
function statusTables(player) {
  if (typeof player.scriptStatusTables === "function") return player.scriptStatusTables();
  const missing = new Proxy({}, {
    get() { throw new Error("Player build lacks scriptStatusTables; rebuild the Player wasm with this script host"); },
  });
  return { storage: missing, spectrum: missing, menu: missing, net: missing, host: missing };
}

export class ScriptHostError extends Error {
  constructor(message, { kind = "trap", phase, exportName, cause } = {}) {
    super(message, { cause });
    this.name = "ScriptHostError";
    this.kind = kind;
    this.phase = phase;
    this.exportName = exportName;
  }
}

export class ScriptHost {
  /** Meter the bytes and cap linear memory at the worker ceiling (2048 pages). */
  static compile(bytes) {
    // A shared main memory stays legal here; the worker transport refuses it.
    try { return compileMeteredScript(bytes, { maximumMemoryPages: SCRIPT_MEMORY_PAGES, sharedMemory: true }); }
    catch (cause) {
      throw new ScriptHostError(`Script cannot be safely metered: ${cause.message}`, {
        kind: "unmetered", phase: "setup", cause,
      });
    }
  }

  constructor(player, module, {
    held = new Set(),
    pointer = { x: -1, y: -1, down: false, inside: false },
    onSoundRequests,
    onWarning = (error) => console.warn(error),
    budgets = {},
    workerModules,
    workerFactory,
    storage = null,
    spectrumProvider = null,
    // Where `la.pushAudio` sends generated audio (ABI 54): `{ rate(), push(
    // Float32Array) -> frames accepted, queued() }`, or null for a page with
    // no audio output, where scripts read a rate of 0 and push nothing.
    audioSink = null,
    // Told when a script's `onSettle` asks its paused host to go on.
    onPlayRequest = null,
    networkGrant = null,
    hostGrant = null,
    // The page's clock, for the time a step spends in the engine (`engineMs`);
    // a host that profiles hands its own, and without one nothing is timed.
    clock = globalThis.performance ?? null,
  } = {}) {
    this._clock = clock;
    this._onPlayRequest = onPlayRequest;
    // Milliseconds spent in the engine's own tick across every step so far,
    // apart from the script's onFrame and onEvent: what a profiler subtracts
    // from a frame's update to tell the script's time from the engine's.
    this.engineMs = 0;
    this.player = player;
    this._statuses = statusTables(player);
    this._held = held;
    this._pointer = pointer;
    this._onSoundRequests = onSoundRequests;
    this._audioSink = audioSink;
    this._onWarning = onWarning;
    this._mem = null;
    this._objectRequests = false;
    this._budgets = { ...DEFAULT_SCRIPT_BUDGETS, ...budgets };
    for (const [name, value] of Object.entries(this._budgets)) {
      if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`Invalid script budget: ${name}`);
    }
    this._phase = null;
    this._motionFuel = 0;
    this._transform = new Map();
    this._dirtyTransforms = new Set();
    // la.createSprite synthetic handle -> real node id, as la_script's
    // StageApplier keeps it (handles start at 0x80000000, above real ids).
    this._sprites = new Map();
    this._nextSprite = 0x80000000;
    this._pendingScript = [];
    this._pendingWarnings = [];
    this._pureScript = false;
    this._pureSceneRead = null;
    this._lastSceneRead = null;
    this._pathEffectContext = null;
    this._textErrorOffset = -1;
    this._textStageIdentity = player.text_stage_identity?.();
    this._pathPendingBytes = 0;
    this._pathPendingUpdates = 0;
    this._pathChanged = false;
    this._storage = storage ?? null;
    this._storageStatus = 0;
    this._storageResultLength = 0;
    // Analysis of the playing mix, served by the page's spectrumProvider
    // (mode 0 waveform → 512 floats, mode 1 FFT → 256 magnitudes). No
    // provider — or one that fails — is silence, not an error: an idle mix
    // *is* silence, and a visualizer keeps working on hosts without one.
    this._spectrumProvider = spectrumProvider ?? null;
    this._spectrumStatus = 0;
    this._spectrumResultLength = 0;
    this._spectrumCapture = new Float32Array(0);
    // The script-built context menu, mirrored from la_script::menu. The
    // page renders it via menuItems() and reports picks via menuPick();
    // an empty model means the page keeps its own default right-click.
    this._menu = { items: [], selection: null, lastStatus: 0 };
    // The host-delegated fetch queue, mirrored from la_script::net. The
    // grant — which endpoints the script may ask for — is the session's
    // validated `network` option; with none, every submit refuses as
    // notConfigured and nothing ever leaves the page.
    this._networkGrant = networkGrant;
    if (networkGrant !== null && (typeof networkGrant !== "object" || !Array.isArray(networkGrant.allow))) {
      throw new TypeError("Invalid script network grant");
    }
    this._net = { slots: new Map(), nextId: 0, lastStatus: 0 };
    this._hostGrant = hostGrant;
    this._hostBridge = hostGrant === null ? null : createHostBridge(hostGrant);
    this._bitmapTextHandles = new Set(player.bitmap_text_handles?.() ?? []);
    this._disposed = false;
    try {
      this._workers = createScriptWorkers({
        owner: player, modules: workerModules, bundled: player.worker_modules?.(), memory: () => this._mem,
        charge: work => this._chargeNative(work), readString: (ptr, len) => this._readGuestString(ptr, len),
        budgets: this._budgets, workerFactory,
      });
      const compiled = ScriptHost.compile(module);
      for (const { module: namespace, name, signature } of scriptFunctionTypes(compiled).imports) {
        if (namespace !== "la") continue;
        const contract = laImportContract(name);
        if (!contract || !name.startsWith("worker")) continue;
        const arities = Array.isArray(contract.arity) ? contract.arity : [contract.arity];
        if (!arities.includes(signature.params.length) ||
            contract.results !== null && signature.results.length !== contract.results ||
            [...signature.params, ...signature.results].some((type) => type !== 0x7f)) {
          throw new ScriptHostError(`Invalid la.${name} signature`, { kind: "import", phase: "setup" });
        }
      }
      const la = this._laBridge();
      const imports = WebAssembly.Module.imports(compiled);
      this._needsSceneRead = imports.some(entry => entry.module === "la" && SCENE_READ_IMPORTS.has(entry.name)) &&
        WebAssembly.Module.exports(compiled).some(entry => entry.kind === "function" &&
          (entry.name.startsWith("__la_ext_convert_") || entry.name.startsWith("__la_ext_cond_") ||
            entry.name.startsWith("__la_ext_path_")));
      for (const entry of imports) {
        const supported = entry.kind === "function" && (
          (entry.module === "la" && Object.hasOwn(la, entry.name)) ||
          (entry.module === "env" && entry.name === "abort")
        );
        if (!supported) {
          throw new ScriptHostError(`Unsupported script import: ${entry.module}.${entry.name} (${entry.kind})`, {
            kind: "import", phase: "setup",
          });
        }
      }
      this.instance = new WebAssembly.Instance(compiled, {
        la,
        env: { abort() { throw new Error("LittleScript called abort()"); } },
      });
      this._mem = this.instance.exports.memory;
      this._fuel = this.instance.exports[FUEL];
      player.set_script_extensions(this._extensionShim());
      player.set_script_worker_cleanup?.(invalidate => {
        if (invalidate) this.dispose(); else this._workers.dispose();
      });
      this._run("setup", "main", () => {
        this.instance.exports[START]?.();
        const declared = this.instance.exports.__la_abi_version?.();
        if (declared !== undefined && (declared >>> 0) > LA_ABI_VERSION) {
          throw new Error(`LittleScript ABI ${declared >>> 0} requires a newer host (supported: ${LA_ABI_VERSION})`);
        }
        this.instance.exports.main?.();
      });
      this.flush();
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  tick(dt) { this._step(dt, true); }

  // Resolve what a paused input changed, with no time passing. No frame
  // elapsed, so `onFrame` does not run; the collision transitions the zero-time
  // tick finds still reach `onEvent`, because the engine reports an Enter once.
  // A script that exports `onSettle` (ABI 56) then hears that its host is paused and
  // took something, a jump included. What it writes there is resolved in turn. An
  // answer other than 0 asks the host to go on: somebody pressed play in the scene.
  settle() {
    this._step(0, false);
    if (this._disposed || typeof this.instance.exports.onSettle !== "function") return;
    const goesOn = this._run("frame", "onSettle", () => this.instance.exports.onSettle());
    if (this.flush()) this._step(0, false);
    if (goesOn && !this._disposed) this._onPlayRequest?.();
  }

  _step(dt, runsFrame) {
    if (this._disposed) return;
    this._run("frame", runsFrame ? "onFrame/onEvent" : "onEvent", () => {
      const ex = this.instance.exports;
      if (runsFrame) ex.onFrame?.();
      this._flushPendingTransforms();
      this._flushObjects();
      this._flushPins();
      if (ex.onEvent) {
        const ev = this._engine(() => this.player.tick_events(dt));
        for (let i = 0; i < ev.length; i += 3) {
          ex.onEvent(ev[i], ev[i + 1], ev[i + 2]);
          if (this._objectRequests || this._pinRequests) {
            this._flushPendingTransforms();
            this._flushObjects();
            this._flushPins();
          }
        }
      } else {
        this._engine(() => this.player.tick(dt));
      }
    });
    this.flush();
  }

  // Run the engine's tick, counting its time into `engineMs` where there is a clock.
  _engine(tick) {
    const started = this._clock?.now();
    try { return tick(); }
    finally { if (this._clock) this.engineMs += this._clock.now() - started; }
  }

  // One budget per outermost phase; nested calls share it (unlike native refuel).
  _run(phase, exportName, fn) {
    const outer = this._phase, saved = this._fuel.value;
    if (outer === null) this._motionFuel = MOTION_FUEL;
    this._phase = phase;
    this._fuel.value = BigInt(this._budgets[phase]);
    try { return fn(); }
    catch (cause) {
      if (cause instanceof ScriptHostError) throw cause;
      const kind = this._fuel.value < 0n ? "budget" : "trap";
      throw new ScriptHostError(`${exportName} ${kind === "budget" ? "exhausted its instruction budget" : "trapped"}`, {
        kind, phase, exportName, cause,
      });
    } finally {
      this._phase = outer;
      if (outer !== null) this._fuel.value = saved;
    }
  }

  /** Call a non-lifecycle export (for example a HUD getter) with a fresh budget. */
  call(name, ...args) {
    if (this._disposed) return;
    const fn = this.instance.exports[name];
    if (typeof fn !== "function" || name === "main" || name === START) {
      throw new ScriptHostError(`Not a callable script export: ${name}`, {
        kind: "export", phase: "action", exportName: name,
      });
    }
    const result = this._run("action", name, () => fn(...args));
    this.flush();
    return result;
  }

  flush() {
    if (this._disposed) return false;
    let changed = this._dirtyTransforms.size > 0;
    let calls = 0;
    // An action can enqueue another listener while writing to the Player.
    while (this._pendingScript.length && !this._disposed) {
      changed = true;
      for (const [name, fn, arg] of this._pendingScript.splice(0)) {
        if (this._disposed) break;
        if (calls++ >= this._budgets.deferredCalls) {
          this._pendingScript.length = 0;
          this._onWarning(new ScriptHostError("Deferred script call budget exhausted", {
            kind: "call-budget", phase: "action", exportName: name,
          }));
          break;
        }
        try {
          this._run("action", name, () => fn(arg));
        } catch (cause) {
          this._onWarning(cause);
        }
      }
    }
    if (!this._disposed) {
      this._flushPendingTransforms();
      changed = this._flushObjects() || changed;
      if (typeof this.player.script_data_flush === "function") {
        changed = this.player.script_data_flush() || changed;
      }
      changed = this._flushPins() || changed;
      this._pumpFetches();
      this._hostBridge?.pump().catch(() => {});
    }
    for (const error of this._pendingWarnings.splice(0)) {
      if (this._disposed) break;
      this._onWarning(error);
    }
    changed = this._pathChanged || changed;
    this._pathChanged = false;
    this._pathPendingBytes = 0;
    this._pathPendingUpdates = 0;
    return changed;
  }

  // The menu the script currently advertises: action objects
  // ({caption, enabled, checked}) with separators as `null`, in call
  // order. Read-only — the script owns the content.
  menuItems() {
    if (this._disposed) return [];
    return this._menu.items.map(item =>
      item ? { ...item } : null);
  }

  // Record the user's pick of item `index`. Only an enabled action is
  // accepted; the script observes it through la.menuSelected.
  menuPick(index) {
    if (this._disposed) return false;
    const item = this._menu.items[index];
    if (!item || !item.enabled) return false;
    this._menu.selection = index;
    return true;
  }

  // Start every submitted-but-unanswered fetch the grant allows. The
  // pump is idempotent — in-flight and answered slots are skipped — and
  // runs from flush(), so answers land between script calls, never
  // mid-step: scene state never depends on the network during a run.
  // The JSON-only rule belongs to session.network's convenience
  // surface; scripts get the raw response bytes, capped.
  _pumpFetches() {
    if (this._disposed || !this._networkGrant) return;
    const grant = this._networkGrant;
    let performing = 0;
    for (const slot of this._net.slots.values()) {
      if (slot.performing) performing++;
    }
    for (const [id, slot] of this._net.slots) {
      if (slot.outcome || slot.performing) continue;
      if (performing >= (grant.maxConcurrent ?? 4)) return;
      let url;
      try { url = new URL(slot.url); }
      catch { this._completeFetch(id, null, this._statuses.net.invalidRequest); continue; }
      if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password || url.hash) {
        this._completeFetch(id, null, this._statuses.net.invalidRequest);
        continue;
      }
      if (!grant.allow.some(entry =>
        entry.origin === url.origin && entry.path === url.pathname && entry.methods.includes(slot.method))) {
        this._completeFetch(id, null, this._statuses.net.denied);
        continue;
      }
      slot.performing = true;
      performing++;
      slot.controller = new AbortController();
      fetchBounded(url.href, {
        grant, method: slot.method, body: slot.method === "GET" ? undefined : slot.body,
        signal: slot.controller.signal, label: "script fetch",
        maxBytes: grant.maxResponseBytes ?? NET_LIMITS.maxResponseBytes,
        timeoutMs: grant.timeoutMs ?? 10_000,
      }).then((answer) => this._completeFetch(id, answer), () => this._completeFetch(id, null));
    }
  }

  // Land the pump's answer. Dropped or already-answered ids are
  // ignored; a failure carries its status, and an oversized answer is
  // refused whole as ioFailed.
  _completeFetch(id, answer, status = this._statuses.net.ioFailed) {
    if (this._disposed) return;
    const slot = this._net.slots.get(id);
    if (!slot || slot.outcome) return;
    slot.performing = false;
    slot.controller = null;
    slot.outcome = answer instanceof Uint8Array && answer.length <= NET_LIMITS.maxResponseBytes
      ? { ok: true, bytes: answer }
      : { ok: false, error: status };
  }

  dispose() {
    this._disposed = true;
    this._workers?.dispose();
    this._pendingScript.length = 0;
    this._pendingWarnings.length = 0;
    this._transform.clear();
    this._dirtyTransforms.clear();
    this._sprites.clear();
    this._pureSceneRead = null;
    this._lastSceneRead = null;
    for (const slot of this._net?.slots.values() ?? []) slot.controller?.abort();
    this._net?.slots.clear();
    this._hostBridge?.dispose();
    this._hostBridge = null;
    this.player = null;
    this._onSoundRequests = null;
    this._onWarning = () => {};
  }

  _extensionShim() {
    const shim = (name, arg, impure, snapshot = null, contours = null) => {
      if (this._disposed) return null;
      if (name === "__la_host_pending_actions") return this._pendingScript.length;
      let fn = this.instance.exports[name];
      // A node handler attribute (`click="onPlay()"`) names the export the
      // SVG and React targets embed as ECMAScript beside the document; the
      // engine asks for it under the extension spelling, so answer the bare
      // name when that is what the module exports.
      if (typeof fn !== "function" && name.startsWith(ACTION_PREFIX)) {
        fn = this.instance.exports[name.slice(ACTION_PREFIX.length)];
      }
      if (typeof fn !== "function") return null;
      if (impure) {
        this._pendingScript.push([name, fn, arg]);
        return 1;
      }
      const outer = this._pureScript;
      const outerRead = this._pureSceneRead;
      const outerPathEffect = this._pathEffectContext;
      try {
        this._pureScript = true;
        this._pathEffectContext = contours instanceof Uint8Array
          ? { handle: arg >>> 0, input: contours.slice(), read: false, output: null }
          : null;
        const answer = this._run("guard", name, () => {
          this._pureSceneRead = null;
          if (snapshot !== null) {
            if (this._lastSceneRead?.source !== snapshot) {
              this._lastSceneRead = { source: snapshot, read: sceneReadSnapshot(snapshot) };
            }
            this._pureSceneRead = this._lastSceneRead.read;
          }
          return fn(arg);
        });
        if (this._pathEffectContext) {
          if (answer !== 1) return answer;
          return this._pathEffectContext.output ?? {
            kind: "host",
            message: `${name}: PathEffect returned without writing contour output`,
          };
        }
        return typeof answer === "number" ? answer : 1;
      } catch (cause) {
        // A warning callback can itself inspect the Player, so it must also
        // wait until the engine's active borrow has returned.
        this._pendingWarnings.push(cause);
        return { kind: "trap", message: String(cause) };
      } finally {
        this._pureScript = outer;
        this._pureSceneRead = outerRead;
        this._pathEffectContext = outerPathEffect;
      }
    };
    shim.sceneReadVersion = this._needsSceneRead ? 1 : 0;
    return shim;
  }

  _drainSoundRequests() {
    const requests = this.player.drain_sound_requests();
    if (!requests.length) return;
    if (this._onSoundRequests) this._onSoundRequests(requests);
    else this._onWarning(new ScriptHostError("LittleScript sound playback needs onSoundRequests", {
      kind: "sound-unavailable", phase: "sound",
    }));
  }

  _chargeNative(work) {
    if (!Number.isSafeInteger(work) || work < 1) throw new Error("Invalid native work charge");
    this._fuel.value -= BigInt(work);
    if (this._fuel.value < 0n) throw new Error("Native-work fuel budget exhausted");
  }

  _chargeMotion(work) {
    this._chargeNative(64);
    if (!Number.isSafeInteger(work) || work < 1 || work > this._motionFuel) {
      this._fuel.value = -1n;
      throw new Error("Native rigid-motion work budget exhausted");
    }
    this._motionFuel -= work;
  }
  _chargeWorld(world, work) {
    if (this.player.world3d_work?.(world >>> 0, 5) === 1) this._chargeMotion(work);
    else this._chargeNative(work);
  }

  // Guest strings cross through the Player's bridge, which runs the shared
  // `la-script` rules (bounds, UTF-8, a kept leading U+FEFF, writes that
  // never split a code point), so this host keeps no second copy of them.
  // The host and the Player wasm ship from one build: a Player without the
  // bridge is a stale build, refused at first use rather than decoded a
  // second way (CQ72).
  _guestMemory(method) {
    const player = this.player;
    if (typeof player[method] !== "function") {
      throw new Error(`Player build lacks ${method}; rebuild the Player wasm with this script host`);
    }
    // No memory means an empty guest: every range then reads as a miss, which
    // is the ABI's InvalidMemory answer, so callers keep one code path (CQ72).
    return new Uint8Array(this._mem ? this._mem.buffer : 0);
  }

  _readGuestString(ptr, len) {
    return this._mem
      ? this.player.readGuestString(this._guestMemory("readGuestString"), ptr >>> 0, len, 0xffffffff) ?? null
      : null;
  }

  _writeGuestString(ptr, text, capacity) {
    return this._mem
      ? this.player.writeGuestString(this._guestMemory("writeGuestString"), ptr >>> 0, text, capacity)
      : 0;
  }

  _laBridge() {
    const p = this.player;
    const jointInteger = value => Number.isInteger(value) && value >= -0x80000000 && value <= 0xffffffff;
    const signedInteger = value => Number.isInteger(value) && value >= -0x80000000 && value <= 0x7fffffff;
    // Guest words cross through the Player's decoder: the alignment, bounds
    // and little-endian read are `script_wire.rs`'s, so this host keeps no
    // second copy of that rule (CQ72/S20-43).
    const guestWords = (ptr, count) =>
      p.readGuestWords(this._guestMemory("readGuestWords"), ptr >>> 0, count >>> 0);
    const navWords = (ptr, count, floats) => floats
      ? p.readGuestFloats(this._guestMemory("readGuestFloats"), ptr >>> 0, count >>> 0)
      : guestWords(ptr, count);
    const jointReject = () => p.joint_record(2);
    // Guest strings cross through the Player's bridge (see _guestMemory).
    const read = (ptr, len) => this._readGuestString(ptr, len);
    const write = (ptr, text, capacity) => this._writeGuestString(ptr, text, capacity);
    const soundControl = (ptr, len, gain, looping, pitch, pan, fade, update) => {
      if (!Number.isInteger(len) || len < 1 || len > 1024 ||
          !Number.isFinite(gain) || gain < 0 || (looping !== 0 && looping !== 1) ||
          !Number.isFinite(pitch) || pitch < 0.0625 || pitch > 16 ||
          !Number.isFinite(pan) || pan < -1 || pan > 1 ||
          !Number.isFinite(fade) || fade < 0 || fade > 3600) {
        throw new Error("Invalid sound name/gain/loop/pitch/pan/fade");
      }
      this._chargeNative(64 + len);
      const sound = read(ptr, len);
      if (!sound) throw new Error("Invalid sound UTF-8 memory");
      p.control_sound(sound, { gain, looping: looping !== 0, pitch, pan, fade }, update);
      this._drainSoundRequests();
    };
    // Data bytes stay a view, and the `utf8` check crosses the same shared
    // bridge: the host must still refuse invalid text before a mutation, but
    // it does so with la-script's decoder, not one of its own (CQ72). The
    // miss codes are the data seam's.
    const dataMemory = (ptr, len, max, utf8 = false) => {
      ptr >>>= 0; len >>>= 0;
      if (len > max) return 5;
      if (!this._mem || ptr + len > this._mem.buffer.byteLength) return 7;
      if (utf8) {
        const [code] = p.readGuestStringBounded(this._guestMemory("readGuestStringBounded"), ptr, len, max);
        if (code !== 0) return code;
      }
      return new Uint8Array(this._mem.buffer, ptr, len);
    };
    // A string this host itself must hold (storage keys and values, menu
    // captions, fetch URLs) is decoded once, by la-script through the
    // Player. A miss keeps the data seam's code so each family maps it to
    // its own status; this host has no decoder to drift (CQ72).
    const guestString = (ptr, len, max) => this._mem
      ? p.readGuestStringBounded(this._guestMemory("readGuestStringBounded"), ptr >>> 0, len, max)
      : [7];
    const dataWrite = (method, ptr, len, value, valueLen, json) => {
      this._chargeNative(p.script_data_work(len >>> 0, valueLen >>> 0, json));
      const path = dataMemory(ptr, len, 256, true);
      if (typeof path === "number") return p.script_data_reject(path);
      const bytes = dataMemory(value, valueLen, 65536, true);
      if (typeof bytes === "number") return p.script_data_reject(bytes);
      const status = p[method](path, bytes);
      return status;
    };
    // Persistent storage mirrors the native ABI: same status codes, same
    // prepaid fuel, reads legal inside pure extensions while writes throw.
    // la-script owns the status codes, the charge formula and the UTF-8
    // encode; the Player hands them over, so none is restated here (CQ72,
    // S20-43). Store failures map onto statuses via data-storage's error
    // `code`; a script never sees a raw store error.
    const { storage: storageStatus, spectrum: spectrumStatus, menu: menuStatus, net: netStatus } = this._statuses;
    const noStorage = () => !this._storage || this._storage.granted?.() === false;
    const storageRecord = (status, length = 0) => {
      this._storageStatus = status;
      this._storageResultLength = length;
      return status;
    };
    const storageFailed = (status, length = 0) => {
      storageRecord(status, length);
      return -1;
    };
    // Data-range failures: data code 5 is LimitExceeded, anything else is
    // an out-of-bounds range, InvalidMemory.
    const storageRangeStatus = (code) =>
      code === 5 ? storageStatus.limitExceeded : storageStatus.invalidMemory;
    // A bounded string's miss, as storage spells it: 5 is the length
    // ceiling, 8 invalid UTF-8, anything else an out-of-bounds range.
    const storageTextStatus = (code) => code === 5 ? storageStatus.limitExceeded
      : code === 8 ? storageStatus.invalidUtf8 : storageStatus.invalidMemory;
    const storageKey = (ptr, len) => {
      const [code, text] = guestString(ptr, len, 256);
      if (code !== 0) return storageTextStatus(code);
      if (text.length === 0) return storageStatus.invalidKey;
      for (const character of text) {
        const byte = character.codePointAt(0);
        if (byte < 0x20 || byte === 0x7f) return storageStatus.invalidKey;
      }
      return text;
    };
    const storageValue = (ptr, len) => {
      const [code, text] = guestString(ptr, len, 65536);
      return code === 0 ? text : storageTextStatus(code);
    };
    const storageOut = (ptr, capacity) => {
      const bytes = dataMemory(ptr, capacity, 65536);
      if (typeof bytes === "number") return storageRangeStatus(bytes);
      return bytes;
    };
    const storageIo = (error) => ({
      limit: storageStatus.limitExceeded,
      conflict: storageStatus.busy,
      missing: storageStatus.missingKey,
    })[error?.code] ?? storageStatus.ioFailed;

    // Spectrum analysis mirrors the native ABI (la_script::spectrum):
    // same codes, same sizes, and a read that refuses a short buffer whole.
    const spectrumSizes = [512, 256];
    const spectrumRecord = (status, length = 0) => {
      this._spectrumStatus = status;
      this._spectrumResultLength = length;
      return status;
    };
    const spectrumFailed = (status, length = 0) => {
      spectrumRecord(status, length);
      return -1;
    };
    // The context menu mirrors the native model (la_script::menu): the
    // same statuses, the same 15-item cap, byte-bounded captions, and a
    // poll protocol — the script builds, the page renders, a pick lands
    // as an index the script consumes. Mutations are writes (the pure
    // guard rejects them); polling the pick is not scene state and stays
    // legal inside pure extensions. la-script's MENU_WORK formula comes
    // through the Player, so the charge is not restated here (CQ72).
    const menuRecord = (status) => {
      this._menu.lastStatus = status;
      return status;
    };
    const menuFailed = (status) => {
      menuRecord(status);
      return -1;
    };
    const menuCaption = (ptr, len) => {
      const [code, text] = guestString(ptr, len, MENU_LIMITS.maxCaptionBytes);
      if (code === 0) return text;
      return code === 5 ? menuStatus.captionTooLong
        : code === 8 ? menuStatus.invalidUtf8 : menuStatus.invalidMemory;
    };
    // Host-delegated fetch mirrors the native ABI (la_script::net):
    // shape refusals at submit, per-request polls, answers that only
    // land between script calls via the flush pump. Without a network
    // grant every submit refuses as notConfigured, the way storage
    // reports an uninstalled backend. la-script's NET_WORK formula comes
    // through the Player, so the charge is not restated here (CQ72).
    const netRecord = (status) => {
      this._net.lastStatus = status;
      return status;
    };
    const netFailed = (status) => {
      netRecord(status);
      return -1;
    };
    const netUrl = (ptr, len) => {
      const [code, text] = guestString(ptr, len, NET_LIMITS.maxUrlBytes);
      if (code !== 0) {
        return code === 5 ? netStatus.invalidRequest
          : code === 8 ? netStatus.invalidUtf8 : netStatus.invalidMemory;
      }
      if (text.length === 0) return netStatus.invalidRequest;
      for (const character of text) {
        const byte = character.codePointAt(0);
        if (byte <= 0x20 || byte === 0x7f || byte === 0x5c) return netStatus.invalidRequest;
      }
      return text;
    };
    const bridge = {
      ...this._workers.imports,
      ...jointControlImports(this, p),
      ...worldEffectsImports(p, {
        chargeWorld: (world, work) => this._chargeWorld(world, work),
        guestMemory: (method) => this._guestMemory(method),
      }),
      // Sprite metadata: the JSON reply and the point-name guest write moved
      // into the Player, so the host only charges and forwards (CQ72).
      spriteMetadataRead: (handle, field) => {
        this._chargeNative(p.sprite_metadata_work());
        return p.sprite_metadata_read(handle >>> 0, field);
      },
      spritePointFind: (handle, scope, ptr, len) => {
        this._chargeNative(p.sprite_metadata_work());
        return p.script_sprite_point_find(this._guestMemory("script_sprite_point_find"),
          handle >>> 0, scope, ptr >>> 0, len >>> 0);
      },
      spritePointName: (handle, scope, index, ptr, capacity) => {
        this._chargeNative(p.sprite_metadata_work());
        return p.script_sprite_point_name(this._guestMemory("script_sprite_point_name"),
          handle >>> 0, scope, index >>> 0, ptr >>> 0, capacity | 0);
      },
      spritePointRead: (handle, scope, index, field) => {
        this._chargeNative(p.sprite_metadata_work());
        return p.sprite_point_read(handle >>> 0, scope, index >>> 0, field);
      },
      spriteMaskRead: (handle, index, field) => {
        this._chargeNative(p.sprite_metadata_work());
        return p.sprite_mask_read(handle >>> 0, index >>> 0, field);
      },
      abiVersion: () => LA_ABI_VERSION,
      stageWidth: () => {
        this._chargeNative(64);
        if (!p.stage_size) throw new Error("stageWidth requires an updated native Player");
        return p.stage_size()[0];
      },
      stageHeight: () => {
        this._chargeNative(64);
        if (!p.stage_size) throw new Error("stageHeight requires an updated native Player");
        return p.stage_size()[1];
      },
      responsiveMode: () => {
        this._chargeNative(64);
        const mode = { mobile: 0, tablet: 1, web: 2 }[p.viewport_mode?.()];
        if (mode === undefined) throw new Error("responsiveMode requires an updated native Player");
        return mode;
      },
      particleEmit: (h,count) => { this._chargeNative(p.particle_work()); return p.particle_emit(h >>> 0,count); },
      particleControl: (h,op) => { this._chargeNative(p.particle_work()); return p.particle_control(h >>> 0,op); },
      particleRead: (h,field) => { this._chargeNative(p.particle_work()); return p.particle_read(h >>> 0,field); },
      particleSample: (h,index,field) => { this._chargeNative(p.particle_work()); return p.particle_sample(h >>> 0,index,field); },
      particleStatus: () => { this._chargeNative(p.particle_work()); return p.particle_status(); },
      groupAdd: (g,h) => { this._chargeNative(p.group_work()); return p.group_add(g,h >>> 0); },
      pinAttach: (h,t,flags) => {
        this._chargeNative(p.pin_work()+this._dirtyTransforms.size*32);
        this._flushPendingTransforms(); this._pinRequests = true; return p.pin_attach(h >>> 0,t >>> 0,flags);
      },
      pinOffset: (h,x,y,a) => {
        this._chargeNative(p.pin_work()+this._dirtyTransforms.size*32);
        this._flushPendingTransforms(); this._pinRequests = true; return p.pin_offset(h >>> 0,x,y,a);
      },
      pinControl: (h,op) => {
        if (op === 0 || op === 1) {
          this._chargeNative(p.pin_query_work()); this._pinRequests = true;
          return p.pin_control(h >>> 0,op);
        }
        this._chargeNative(p.pin_work()+this._dirtyTransforms.size*32);
        this._flushPendingTransforms(); this._pinRequests = true; return p.pin_control(h >>> 0,op);
      },
      pinRead: (h,field) => { this._chargeNative(p.pin_query_work()); return p.pin_read(h >>> 0,field); },
      pinTarget: h => { this._chargeNative(p.pin_query_work()); return p.pin_target(h >>> 0); },
      pinCount: () => { this._chargeNative(p.pin_query_work()); return p.pin_count(); },
      pinStatus: () => { this._chargeNative(p.pin_query_work()); return p.pin_status(); },
      groupRemove: (g,h) => { this._chargeNative(p.group_work()); return p.group_remove(g,h >>> 0); },
      groupClear: g => { this._chargeNative(p.group_scan_work()); return p.group_clear(g); },
      selectGroup: (s,g) => { this._chargeNative(p.group_scan_work()); return p.select_group(s,g); },
      selectBounds: (s,g,x,y,w,h) => {
        this._chargeNative(p.selection_work() + this._dirtyTransforms.size * 32);
        this._flushPendingTransforms();
        return p.select_bounds(s,g,x,y,w,h);
      },
      selectRadius: (s,g,x,y,r) => {
        this._chargeNative(p.selection_work() + this._dirtyTransforms.size * 32);
        this._flushPendingTransforms();
        return p.select_radius(s,g,x,y,r);
      },
      selectionCount: s => { this._chargeNative(p.group_work()); return p.selection_count(s); },
      selectionAt: (s,index) => { this._chargeNative(p.group_work()); return p.selection_at(s,index); },
      selectionStatus: () => { this._chargeNative(p.group_work()); return p.selection_status(); },
      tilemapGet: (h, x, y) => { this._chargeNative(p.tilemap_work()); return p.tilemap_get(h >>> 0, x, y); },
      tilemapSet: (h, x, y, frame) => { this._chargeNative(p.tilemap_work()); return p.tilemap_set(h >>> 0, x, y, frame); },
      tilemapRead: (h, field) => { this._chargeNative(p.tilemap_work()); return p.tilemap_read(h >>> 0, field); },
      tilemapStatus: () => { this._chargeNative(p.tilemap_work()); return p.tilemap_status(); },
      tileOffset: (h, x, y) => { this._chargeNative(p.tile_work()); return p.tile_offset(h >>> 0, x, y); },
      tileScroll: (h, x, y) => { this._chargeNative(p.tile_work()); return p.tile_scroll(h >>> 0, x, y); },
      tileRead: (h, field) => { this._chargeNative(p.tile_work()); return p.tile_read(h >>> 0, field); },
      tileStatus: () => { this._chargeNative(p.tile_work()); return p.tile_status(); },
      atlasControl: (h, operation, value) => { this._chargeNative(p.atlas_work()); return p.atlas_control(h >>> 0, operation, value); },
      atlasRead: (h, field) => { this._chargeNative(p.atlas_work()); return p.atlas_read(h >>> 0, field); },
      atlasStatus: () => { this._chargeNative(p.atlas_work()); return p.atlas_status(); },
      atlasClip: (h, ptr, len) => { this._chargeNative(p.atlas_work()); return p.atlas_clip(h >>> 0, len > 0 && len <= 64 ? read(ptr, len) ?? "" : ""); },
      bodySetAngularVelocity: (h, value) => { this._chargeNative(p.body_angular_work()); return p.body_set_angular_velocity(h >>> 0, value); },
      bodySetTorque: (h, value) => { this._chargeNative(p.body_angular_work()); return p.body_set_torque(h >>> 0, value); },
      bodyApplyAngularImpulse: (h, value) => { this._chargeNative(p.body_angular_work()); return p.body_apply_angular_impulse(h >>> 0, value); },
      bodyAngularVelocity: (h) => { this._chargeNative(p.body_angular_work()); return p.body_angular_velocity(h >>> 0); },
      bodyTorque: (h) => { this._chargeNative(p.body_angular_work()); return p.body_torque(h >>> 0); },
      bodyInverseInertia: (h) => { this._chargeNative(p.body_angular_work()); return p.body_inverse_inertia(h >>> 0); },
      bodyAngle: (h) => { this._chargeNative(p.body_angular_work()); return p.body_angle(h >>> 0); },
      bodyAngularStatus: () => { this._chargeNative(p.body_angular_work()); return p.body_angular_status(); },
      jointFind: (ptr, len) => {
        this._chargeNative(16_384);
        if (!jointInteger(ptr) || !Number.isInteger(len) || len < 1 || len > 64 ||
            !this._mem || (ptr >>> 0) + len > this._mem.buffer.byteLength) {
          jointReject(); return 0;
        }
        return p.joint_find(new Uint8Array(this._mem.buffer, ptr >>> 0, len));
      },
      jointSetTarget: (id, x, y) => {
        this._chargeNative(16_384);
        if (!jointInteger(id) || !Number.isFinite(x) || !Number.isFinite(y) ||
            !Number.isFinite(Math.fround(x)) || !Number.isFinite(Math.fround(y))) return jointReject();
        return p.joint_set_target(id >>> 0, Math.fround(x), Math.fround(y));
      },
      jointSetEnabled: (id, enabled) => {
        this._chargeNative(16_384);
        if (!jointInteger(id) || (enabled !== 0 && enabled !== 1)) return jointReject();
        return p.joint_set_enabled(id >>> 0, enabled);
      },
      jointRead: (id, field) => {
        this._chargeNative(16_384);
        if (!jointInteger(id) || !Number.isInteger(field) || field < 0 || field > 20) {
          jointReject(); return NaN;
        }
        return p.joint_read(id >>> 0, field);
      },
      jointStatus: () => { this._chargeNative(16_384); return p.joint_status(); },
      healthConfigure: (h, maximum, cooldown) => { this._chargeNative(p.health_work()); return p.health_configure(h >>> 0, maximum, cooldown); },
      healthSet: (h, amount) => { this._chargeNative(p.health_work()); return p.health_set(h >>> 0, amount); },
      healthDamage: (h, amount) => { this._chargeNative(p.health_work()); return p.health_damage(h >>> 0, amount); },
      healthHeal: (h, amount) => { this._chargeNative(p.health_work()); return p.health_heal(h >>> 0, amount); },
      healthCurrent: (h) => { this._chargeNative(p.health_work()); return p.health_current(h >>> 0); },
      healthMaximum: (h) => { this._chargeNative(p.health_work()); return p.health_maximum(h >>> 0); },
      healthInvulnerability: (h) => { this._chargeNative(p.health_work()); return p.health_invulnerability(h >>> 0); },
      healthDead: (h) => { this._chargeNative(p.health_work()); return p.health_dead(h >>> 0); },
      healthRemove: (h) => { this._chargeNative(p.health_work()); return p.health_remove(h >>> 0); },
      healthClear: () => { this._chargeNative(p.health_clear_work()); return p.health_clear(); },
      healthStatus: () => { this._chargeNative(1); return p.health_status(); },
      inventoryConfigure: (h, slots, limit) => { this._chargeNative(p.inventory_work()); return p.inventory_configure(h >>> 0, slots >>> 0, limit >>> 0); },
      inventoryAdd: (h, item, amount) => { this._chargeNative(p.inventory_work()); return p.inventory_add(h >>> 0, item >>> 0, amount >>> 0); },
      inventoryTransfer: (source, destination, item, amount) => {
        this._chargeNative(p.inventory_transfer_work());
        return p.inventory_transfer(source >>> 0, destination >>> 0, item >>> 0, amount >>> 0);
      },
      inventoryCraft: (h, inputsPtr, inputsCount, outputsPtr, outputsCount) => {
        this._chargeNative(p.inventory_craft_work());
        if (inputsCount < 1 || inputsCount > 16 || outputsCount < 1 || outputsCount > 16) {
          return p.inventory_craft(h >>> 0, new Uint32Array(), new Uint32Array());
        }
        const inputs = guestWords(inputsPtr, inputsCount * 2);
        const outputs = guestWords(outputsPtr, outputsCount * 2);
        return p.inventory_craft(h >>> 0, inputs, outputs);
      },
      inventoryRemoveItem: (h, item, amount) => { this._chargeNative(p.inventory_work()); return p.inventory_remove_item(h >>> 0, item >>> 0, amount >>> 0); },
      inventoryCount: (h, item) => { this._chargeNative(p.inventory_work()); return p.inventory_count(h >>> 0, item >>> 0); },
      inventorySlotItem: (h, slot) => { this._chargeNative(p.inventory_work()); return p.inventory_slot_item(h >>> 0, slot >>> 0); },
      inventorySlotAmount: (h, slot) => { this._chargeNative(p.inventory_work()); return p.inventory_slot_amount(h >>> 0, slot >>> 0); },
      inventorySlotCount: (h) => { this._chargeNative(p.inventory_work()); return p.inventory_slot_count(h >>> 0); },
      inventoryStackLimit: (h) => { this._chargeNative(p.inventory_work()); return p.inventory_stack_limit(h >>> 0); },
      inventoryClear: (h) => { this._chargeNative(p.inventory_work()); return p.inventory_clear(h >>> 0); },
      inventoryRemove: (h) => { this._chargeNative(p.inventory_work()); return p.inventory_remove(h >>> 0); },
      inventoryRemoveAll: () => { this._chargeNative(p.inventory_clear_work()); return p.inventory_remove_all(); },
      inventoryStatus: () => { this._chargeNative(1); return p.inventory_status(); },
      platformConfigure: (h, solid, oneWay, ladder) => { this._chargeNative(p.platform_work()); return p.platform_configure(h >>> 0, solid >>> 0, oneWay >>> 0, ladder >>> 0); },
      platformParameter: (h, field, value) => { this._chargeNative(p.platform_work()); return p.platform_parameter(h >>> 0, field, value); },
      platformInput: (h, x, y, jump, drop) => { this._chargeNative(p.platform_work()); return p.platform_input(h >>> 0, x, y, jump, drop); },
      platformSetEnabled: (h, enabled) => { this._chargeNative(p.platform_work()); return p.platform_set_enabled(h >>> 0, enabled); },
      platformRemove: (h) => { this._chargeNative(p.platform_work()); return p.platform_remove(h >>> 0); },
      platformState: (h, field) => { this._chargeNative(p.platform_work()); return p.platform_state(h >>> 0, field); },
      platformStatus: () => { this._chargeNative(p.platform_work()); return p.platform_status(); },
      topDownConfigure: (h, speed, acceleration, deceleration, normalize, rotate) => { this._chargeNative(p.top_down_work()); return p.top_down_configure(h >>> 0, speed, acceleration, deceleration, normalize, rotate); },
      topDownInput: (h, x, y) => { this._chargeNative(p.top_down_work()); return p.top_down_input(h >>> 0, x, y); },
      topDownSetEnabled: (h, enabled) => { this._chargeNative(p.top_down_work()); return p.top_down_set_enabled(h >>> 0, enabled); },
      topDownRemove: (h) => { this._chargeNative(p.top_down_work()); return p.top_down_remove(h >>> 0); },
      topDownEnabled: (h) => { this._chargeNative(p.top_down_work()); return p.top_down_enabled(h >>> 0); },
      topDownVelocityX: (h) => { this._chargeNative(p.top_down_work()); return p.top_down_velocity_x(h >>> 0); },
      topDownVelocityY: (h) => { this._chargeNative(p.top_down_work()); return p.top_down_velocity_y(h >>> 0); },
      topDownSpeed: (h) => { this._chargeNative(p.top_down_work()); return p.top_down_speed(h >>> 0); },
      topDownStatus: () => { this._chargeNative(p.top_down_work()); return p.top_down_status(); },
      objectConfigure: (capacity) => { this._chargeNative(p.object_configure_work()); return p.object_configure(capacity); },
      objectRequestSpawn: (template, x, y) => {
        this._chargeNative(p.object_mutation_work());
        const status = p.object_request_spawn(template >>> 0, x, y);
        if (status === 0) this._objectRequests = true;
        return status;
      },
      objectRequestDestroy: (handle) => {
        this._chargeNative(p.object_mutation_work());
        const status = p.object_request_destroy(handle >>> 0);
        if (status === 0) this._objectRequests = true;
        return status;
      },
      objectCount: () => { this._chargeNative(p.object_query_work()); return p.object_count(); },
      objectAt: (index) => { this._chargeNative(p.object_query_work()); return p.object_at(index); },
      objectLastSpawned: () => { this._chargeNative(p.object_query_work()); return p.object_last_spawned(); },
      objectStatus: () => { this._chargeNative(1); return p.object_status(); },
      prefabConfigure: (capacity) => { this._chargeNative(p.prefab_work(0xffffffff)); return p.prefab_configure(capacity >>> 0); },
      prefabFind: (ptr, len) => {
        this._chargeNative(p.prefab_work(0xffffffff));
        return p.prefab_find(this._guestMemory("prefab_find"), ptr >>> 0, len);
      },
      prefabRequestSpawn: (template, parent, x, y) => {
        this._chargeNative(p.prefab_work(template >>> 0));
        const receipt = p.prefab_request_spawn(template >>> 0, parent >>> 0, x, y);
        if ((receipt >>> 0) !== 0xffffffff) this._objectRequests = true;
        return receipt;
      },
      prefabRequestDestroy: (root) => {
        this._chargeNative(p.prefab_work(0xffffffff));
        const receipt = p.prefab_request_destroy(root >>> 0);
        if ((receipt >>> 0) !== 0xffffffff) this._objectRequests = true;
        return receipt;
      },
      prefabResult: (receipt, ptr) => {
        this._chargeNative(p.prefab_work(0xffffffff));
        return p.prefab_result(this._guestMemory("prefab_result"), receipt >>> 0, ptr >>> 0);
      },
      prefabGetPart: (root, ptr, len) => {
        this._chargeNative(p.prefab_work(0xffffffff));
        return p.prefab_get_part(this._guestMemory("prefab_get_part"), root >>> 0, ptr >>> 0, len);
      },
      prefabReleaseReceipt: (receipt) => { this._chargeNative(p.prefab_work(0xffffffff)); return p.prefab_release_receipt(receipt >>> 0); },
      prefabCancel: (receipt) => { this._chargeNative(p.prefab_work(0xffffffff)); return p.prefab_cancel(receipt >>> 0); },
      prefabCount: () => { this._chargeNative(p.prefab_work(0xffffffff)); return p.prefab_count(); },
      prefabStatus: () => { this._chargeNative(p.prefab_work(0xffffffff)); return p.prefab_status(); },
      rayCast: (x, y, endX, endY, mask, exclude, mode) => {
        this._chargeNative(p.raycast_work() + this._dirtyTransforms.size * 32);
        this._flushPendingTransforms();
        return p.ray_cast({ x, y, end_x: endX, end_y: endY }, mask >>> 0, exclude >>> 0, mode);
      },
      rayStatus: () => { this._chargeNative(1); return p.ray_status(); },
      rayHitCount: () => { this._chargeNative(1); return p.ray_hit_count(); },
      rayHitNode: (index) => { this._chargeNative(1); return p.ray_hit_node(index); },
      rayHitFraction: (index) => { this._chargeNative(1); return p.ray_hit_fraction(index); },
      rayHitX: (index) => { this._chargeNative(1); return p.ray_hit_x(index); },
      rayHitY: (index) => { this._chargeNative(1); return p.ray_hit_y(index); },
      rayHitNormalX: (index) => { this._chargeNative(1); return p.ray_hit_normal_x(index); },
      rayHitNormalY: (index) => { this._chargeNative(1); return p.ray_hit_normal_y(index); },
      linksConfigure: (capacity) => { this._chargeNative(p.links_scan_work()); return p.links_configure(capacity); },
      linkObjects: (a, b) => { this._chargeNative(p.links_pair_work()); return p.link_objects(a >>> 0, b >>> 0); },
      unlinkObjects: (a, b) => { this._chargeNative(p.links_pair_work()); return p.unlink_objects(a >>> 0, b >>> 0); },
      unlinkAllObjects: (h) => { this._chargeNative(p.links_scan_work()); return p.unlink_all_objects(h >>> 0); },
      objectsLinked: (a, b) => { this._chargeNative(p.links_pair_work()); return p.objects_linked(a >>> 0, b >>> 0); },
      linkedObjectCount: (h) => { this._chargeNative(p.links_pair_work()); return p.linked_object_count(h >>> 0); },
      linkedObjectAt: (h, index) => { this._chargeNative(p.links_enum_work()); return p.linked_object_at(h >>> 0, index); },
      linksStatus: () => { this._chargeNative(1); return p.links_status(); },
      timerConfigure: (capacity) => {
        this._chargeNative(p.timer_configure_work());
        return p.timer_configure(capacity);
      },
      timerCreate: (ptr, len) => {
        this._chargeNative(p.timer_create_work());
        return p.timer_create(len > 0 && len <= 128 ? read(ptr, len) : null);
      },
      timerReset: (handle, seconds) => { this._chargeNative(16); return p.timer_reset(handle, seconds); },
      timerPause: (handle) => { this._chargeNative(16); return p.timer_pause(handle); },
      timerResume: (handle) => { this._chargeNative(16); return p.timer_resume(handle); },
      timerRemove: (handle) => { this._chargeNative(16); return p.timer_remove(handle); },
      timerValue: (handle) => { this._chargeNative(16); return p.timer_value(handle); },
      timerPaused: (handle) => { this._chargeNative(16); return p.timer_paused(handle); },
      timerStatus: () => { this._chargeNative(1); return p.timer_status(); },
      sceneTime: () => { this._chargeNative(1); return p.scene_time(); },
      sceneDelta: () => { this._chargeNative(1); return p.scene_delta(); },
      imageTintSet: (h, rgba) => { this._chargeNative(p.image_tint_work()); return p.image_tint_set(h >>> 0, rgba >>> 0); },
      imageTintGet: (h) => { this._chargeNative(p.image_tint_work()); return p.image_tint_get(h >>> 0); },
      imageTintStatus: () => { this._chargeNative(p.image_tint_work()); return p.image_tint_status(); },
      meshRayCast: (h, sx, sy, sz, ex, ey, ez, flags) => {
        this._chargeNative(p.mesh_ray_work(h >>> 0));
        return p.mesh_ray_cast(h >>> 0, { sx, sy, sz, ex, ey, ez }, flags >>> 0);
      },
      meshRayCount: () => { this._chargeNative(16); return p.mesh_ray_count(); },
      meshRayTriangle: (index) => { this._chargeNative(16); return p.mesh_ray_triangle(index >>> 0); },
      meshRayRead: (index, field) => { this._chargeNative(16); return p.mesh_ray_read(index >>> 0, field >>> 0); },
      meshRayStatus: () => { this._chargeNative(16); return p.mesh_ray_status(); },
      world3dModel: (world, ptr, len) => {
        this._chargeNative(p.world3d_work(world >>> 0, 3));
        const bytes = dataMemory(ptr, len, 128);
        if (typeof bytes === "number") { p.world3d_reject(2); return 0xffffffff; }
        return p.world3d_model(world >>> 0, bytes);
      },
      world3dUpdate: (world, ptr, count) => {
        this._chargeWorld(world, p.world3d_work(world >>> 0, 1));
        count >>>= 0;
        if (count > 64) return p.world3d_reject(4);
        const bytes = dataMemory(ptr, count * 48, 3072);
        if (typeof bytes === "number") return p.world3d_reject(4);
        return p.world3d_update(world >>> 0, bytes);
      },
      world3dRead: (world, model, field) => {
        this._chargeNative(64); return p.world3d_read(world >>> 0, model >>> 0, field >>> 0);
      },
      world3dCast: (world, sx, sy, sz, ex, ey, ez, flags) => {
        this._chargeNative(p.world3d_work(world >>> 0, 2));
        return p.world3d_cast(world >>> 0, { sx, sy, sz, ex, ey, ez }, flags >>> 0);
      },
      world3dHitCount: () => { this._chargeNative(64); return p.world3d_hit_count(); },
      world3dHitModel: index => { this._chargeNative(64); return p.world3d_hit_model(index >>> 0); },
      world3dHitTriangle: index => { this._chargeNative(64); return p.world3d_hit_triangle(index >>> 0); },
      world3dHitRead: (index, field) => { this._chargeNative(64); return p.world3d_hit_read(index >>> 0, field >>> 0); },
      world3dStatus: () => { this._chargeNative(64); return p.world3d_status(); },
      world3dGameplayCommand: (world, ptr, len) => {
        this._chargeWorld(world, p.world3d_gameplay_work(world >>> 0));
        if (len !== 64) return p.world3d_reject(2);
        const bytes = dataMemory(ptr, len, 64);
        if (typeof bytes === "number") return p.world3d_reject(2);
        return p.world3d_gameplay_command(world >>> 0, bytes);
      },
      world3dGameplayRead: (world, model, field) => {
        this._chargeNative(64); return p.world3d_gameplay_read(world >>> 0, model >>> 0, field >>> 0);
      },
      world3dGameplayEvent: (world, index, field) => {
        this._chargeNative(64); return p.world3d_gameplay_event(world >>> 0, index >>> 0, field >>> 0);
      },
      world3dAnimationClip: (world, model, ptr, len) => {
        this._chargeNative(p.world3d_work(world >>> 0, 3));
        const bytes = dataMemory(ptr, len, 128);
        if (typeof bytes === "number") { p.world3d_reject(2); return 0xffffffff; }
        return p.world3d_animation_clip(world >>> 0, model >>> 0, bytes);
      },
      world3dAnimationCommand: (world, model, ptr, len) => {
        this._chargeMotion(p.world3d_work(world >>> 0, 4));
        const bytes = dataMemory(ptr, len, 40);
        if (typeof bytes === "number") return p.world3d_reject(2);
        return p.world3d_animation_command(world >>> 0, model >>> 0, bytes);
      },
      world3dAnimationRead: (world, model, field) => {
        this._chargeNative(64); return p.world3d_animation_read(world >>> 0, model >>> 0, field >>> 0);
      },
      // The packets are decoded in la_script::physics3d; the host only asks
      // for the charged operation, charges, and forwards the raw range (CQ72).
      physics3dConfigure: (world, ptr, len) => {
        const mem = this._guestMemory("physics3d_configuration_operation");
        const operation = p.physics3d_configuration_operation(mem, ptr >>> 0, len >>> 0);
        if (operation !== 1) this._chargeMotion(p.physics3d_work(world >>> 0, operation));
        else this._chargeWorld(world, p.physics3d_work(world >>> 0, 1));
        return p.script_physics3d_configure(this._guestMemory("script_physics3d_configure"), world >>> 0, ptr >>> 0, len >>> 0);
      },
      physics3dCommand: (world, ptr, count) => {
        count >>>= 0;
        const mem = this._guestMemory("physics3d_command_operation");
        const operation = p.physics3d_command_operation(mem, ptr >>> 0, count);
        this._chargeWorld(world, p.physics3d_work(world >>> 0, operation));
        return p.script_physics3d_command(this._guestMemory("script_physics3d_command"), world >>> 0, ptr >>> 0, count);
      },
      physics3dQuery: (world, ptr, length, output, capacity) => {
        this._chargeWorld(world, p.physics3d_work(world >>> 0, 7));
        return p.script_physics3d_query(this._guestMemory("script_physics3d_query"),
          world | 0, ptr | 0, length | 0, output | 0, capacity | 0);
      },
      physics3dRead: (world, model, field) => {
        this._chargeNative(64); return p.physics3d_read(world >>> 0, model >>> 0, field >>> 0);
      },
      physics3dHash: (world, half) => {
        this._chargeNative(p.physics3d_work(world >>> 0, 3)); return p.physics3d_hash(world >>> 0, half >>> 0);
      },
      physics3dContactCount: () => { this._chargeNative(64); return p.physics3d_contact_count(); },
      physics3dContactModel: (index, side) => { this._chargeNative(64); return p.physics3d_contact_model(index >>> 0, side >>> 0); },
      physics3dContactRead: (index, field) => { this._chargeNative(64); return p.physics3d_contact_read(index >>> 0, field >>> 0); },
      physics3dStatus: () => { this._chargeNative(64); return p.physics3d_status(); },
      navMeshConfigure: (vp, vc, tp, tc) => {
        this._chargeNative(p.navmesh_configure_work(vc, tc));
        if (vc < 3 || vc > 256 || tc < 1 || tc > 256) {
          return p.navmesh_configure(new Float32Array(), new Uint32Array());
        }
        return p.navmesh_configure(navWords(vp, vc * 2, true), navWords(tp, tc * 3, false));
      },
      navMeshGenerate: (vp, vc, tp, tc) => {
        const valid = Number.isInteger(vc) && vc >= 3 && vc <= 256 &&
          Number.isInteger(tc) && tc >= 1 && tc <= 256;
        this._chargeNative(p.navmesh_configure_work(valid ? vc : 0, valid ? tc : 0));
        if (!valid) return p.navmesh_generate(new Float32Array(), new Uint32Array());
        return p.navmesh_generate(navWords(vp, vc * 2, true), navWords(tp, tc * 3, false));
      },
      navMeshCarve: (obstacle, ptr, count) => {
        this._chargeNative(p.navmesh_carve_work());
        if (!jointInteger(obstacle)) throw new Error("Invalid native obstacle handle");
        if (!Number.isInteger(count) || count !== 0 && (count < 3 || count > 16)) {
          return p.navmesh_carve(obstacle >>> 0, new Float32Array(1));
        }
        return p.navmesh_carve(obstacle >>> 0, navWords(ptr, count * 2, true));
      },
      navMeshLayerCommand: (ptr, length) => {
        const valid = jointInteger(ptr) && jointInteger(length);
        this._chargeNative(p.navmesh_layer_decode_work(valid ? length >>> 0 : 0));
        if (!valid || (length >>> 0) > 65536) return 17;
        ptr >>>= 0; length >>>= 0;
        if (!this._mem || ptr + length > this._mem.buffer.byteLength) {
          throw new Error("Navmesh memory is unaligned or out of bounds");
        }
        const input = new Uint8Array(this._mem.buffer, ptr, length).slice();
        this._chargeNative(p.navmesh_layer_work(input));
        return p.navmesh_layer_command(input);
      },
      navMeshLayerRead: (field, index) => {
        this._chargeNative(16);
        if (!signedInteger(field) || !signedInteger(index)) throw new Error("Invalid native navigation query");
        return p.navmesh_layer_read(field, index);
      },
      navMeshFindPath: (sx, sy, gx, gy, budget) => {
        this._chargeNative(p.navmesh_search_work(budget));
        return p.navmesh_find_path(sx, sy, gx, gy, budget);
      },
      navMeshFindPathRadius: (sx, sy, gx, gy, radius, budget) => {
        this._chargeNative(p.navmesh_radius_search_work(radius, budget));
        return p.navmesh_find_path_radius(sx, sy, gx, gy, radius, budget);
      },
      navMeshSetBlocked: (triangle, blocked) => { this._chargeNative(4096); return p.navmesh_set_blocked(triangle, blocked); },
      navMeshBlocked: triangle => { this._chargeNative(16); return p.navmesh_blocked(triangle); },
      navMeshMoveVertex: (vertex, x, y) => {
        this._chargeNative(p.navmesh_move_vertex_work());
        return p.navmesh_move_vertex(vertex, x, y);
      },
      navMeshLocate: (x, y) => { this._chargeNative(p.navmesh_locate_work()); return p.navmesh_locate(x, y); },
      navMeshClear: () => { this._chargeNative(4096); return p.navmesh_clear(); },
      navMeshPathLength: () => { this._chargeNative(16); return p.navmesh_path_length(); },
      navMeshPathX: (index) => { this._chargeNative(16); return p.navmesh_path_x(index); },
      navMeshPathY: (index) => { this._chargeNative(16); return p.navmesh_path_y(index); },
      navMeshRead: (field) => { this._chargeNative(16); return p.navmesh_read(field); },
      navMeshStatus: () => { this._chargeNative(16); return p.navmesh_status(); },
      // The request decode, the grid call and the 16-byte answer write are
      // the Player's, so the host forwards its guest view and the ABI words
      // instead of a packet it framed itself (S20-43).
      gridConvert: (kind, operation, ptr, length, out) => {
        this._chargeNative(p.grid_work());
        return p.scriptGridConvert(this._guestMemory("scriptGridConvert"),
          kind, operation, ptr >>> 0, length >>> 0, out >>> 0);
      },
      gridDistance: (kind, a, b, c, d) => {
        this._chargeNative(p.grid_work());
        return p.grid_distance(kind, a, b, c, d);
      },
      navConfigure: (width, height, diagonal) => {
        this._chargeNative(p.navigation_configure_work(width, height));
        return p.navigation_configure(width, height, diagonal);
      },
      navSetBlocked: (x, y, blocked) => {
        this._chargeNative(1);
        return p.navigation_set_blocked(x, y, blocked !== 0);
      },
      navBlocked: (x, y) => {
        this._chargeNative(1);
        return p.navigation_blocked(x, y);
      },
      navFindPath: (sx, sy, gx, gy, budget) => {
        this._chargeNative(p.navigation_search_work(budget));
        return p.navigation_find_path(sx, sy, gx, gy, budget);
      },
      navPathLength: () => { this._chargeNative(1); return p.navigation_path_length(); },
      navPathX: (index) => { this._chargeNative(1); return p.navigation_path_x(index); },
      navPathY: (index) => { this._chargeNative(1); return p.navigation_path_y(index); },
      navStatus: () => { this._chargeNative(1); return p.navigation_status(); },
      navExpanded: () => { this._chargeNative(1); return p.navigation_expanded(); },
      navBodyCommand: (operation, ptr, length) => {
        const valid = signedInteger(operation) && jointInteger(ptr) && Number.isInteger(length);
        this._chargeNative(p.navigation_body_work(valid ? operation : -1));
        if (!valid || !this._mem || length < 0 || length > 96 || length % 8 !== 0 ||
            (ptr >>> 0) + length > this._mem.buffer.byteLength) return 14;
        const input = new Uint8Array(this._mem.buffer, ptr >>> 0, length).slice();
        if (operation === 0) this._chargeNative(p.navigation_body_profile_work(input));
        return p.navigation_body_command(operation, input);
      },
      navBodyQuery: (field, a, b) => {
        this._chargeNative(p.navigation_body_query_work());
        if (![field, a, b].every(signedInteger)) throw new Error("Invalid native navigation query");
        return p.navigation_body_query(field, a, b);
      },
      dataNumber: (ptr, len) => {
        this._chargeNative(1024 + Math.min(len >>> 0, 256) * 8);
        if (len < 0 || len > 256) return NaN;
        const path = read(ptr, len);
        return path === null ? NaN : (p.data_number(path) ?? NaN);
      },
      dataStringEquals: (ptr, len, value, valueLen) => {
        this._chargeNative(1024 + Math.min(len >>> 0, 256) * 8 + Math.min(valueLen >>> 0, 65536) * 16);
        if (len < 0 || len > 256 || valueLen < 0 || valueLen > 65536) return 0;
        const path = read(ptr, len), expected = read(value, valueLen);
        return path !== null && expected !== null && p.script_data_string_equals(path, expected) ? 1 : 0;
      },
      dataSetNumber: (ptr, len, value) => {
        this._chargeNative(p.script_data_work(len >>> 0, 0, false));
        const path = dataMemory(ptr, len, 256, true);
        const status = typeof path === "number" ? p.script_data_reject(path) : p.script_data_set_number(path, value);
        return status;
      },
      dataSetBoolean: (ptr, len, value) => {
        this._chargeNative(p.script_data_work(len >>> 0, 0, false));
        const path = dataMemory(ptr, len, 256, true);
        const status = typeof path === "number" ? p.script_data_reject(path) : p.script_data_set_boolean(path, value);
        return status;
      },
      dataBoolean: (ptr, len) => {
        this._chargeNative(p.script_data_work(len >>> 0, 0, false));
        const path = dataMemory(ptr, len, 256, true);
        if (typeof path === "number") { p.script_data_reject(path); return -1; }
        return p.script_data_boolean(path);
      },
      dataSetString: (ptr, len, value, valueLen) => dataWrite("script_data_set_string", ptr, len, value, valueLen, false),
      dataWriteJson: (ptr, len, value, valueLen) => dataWrite("script_data_write_json", ptr, len, value, valueLen, true),
      dataReadJson: (ptr, len, out, capacity) => {
        this._chargeNative(p.script_data_work(len >>> 0, capacity >>> 0, true));
        const path = dataMemory(ptr, len, 256, true);
        if (typeof path === "number") { p.script_data_reject(path); return -1; }
        const output = dataMemory(out, capacity, 65536);
        if (typeof output === "number") { p.script_data_reject(output); return -1; }
        const bytes = p.script_data_read_json(path, capacity >>> 0);
        if (p.script_data_status() !== 0) return -1;
        output.set(bytes);
        return bytes.length;
      },
      dataStatus: () => { this._chargeNative(1); return p.script_data_status(); },
      dataResultLength: () => { this._chargeNative(1); return p.script_data_result_length(); },
      dataRevision: () => { this._chargeNative(1); return p.script_data_revision(); },
      storageWrite: (key, keyLen, value, valueLen) => {
        if (noStorage()) return storageRecord(storageStatus.notConfigured);
        let used = 0;
        try { used = this._storage.bytes(); }
        catch (error) { return storageRecord(storageIo(error)); }
        this._chargeNative(p.script_storage_work(keyLen >>> 0, valueLen >>> 0, used));
        const name = storageKey(key, keyLen);
        if (typeof name === "number") return storageRecord(name);
        const text = storageValue(value, valueLen);
        if (typeof text === "number") return storageRecord(text);
        try {
          this._storage.write(name, text);
          return storageRecord(storageStatus.success);
        } catch (error) { return storageRecord(storageIo(error)); }
      },
      storageRead: (key, keyLen, out, capacity) => {
        if (noStorage()) return storageFailed(storageStatus.notConfigured);
        let used = 0;
        try { used = this._storage.bytes(); }
        catch (error) { return storageFailed(storageIo(error)); }
        this._chargeNative(p.script_storage_work(keyLen >>> 0, capacity >>> 0, used));
        const name = storageKey(key, keyLen);
        if (typeof name === "number") return storageFailed(name);
        const buffer = storageOut(out, capacity);
        if (typeof buffer === "number") return storageFailed(buffer);
        let value;
        try { value = this._storage.read(name); }
        catch (error) { return storageFailed(storageIo(error)); }
        if (typeof value !== "string") return storageFailed(storageStatus.ioFailed);
        // `buffer` is the validated output range; its length is what the
        // Player's encoder may fill.
        const [status, length] = p.writeGuestStorageText(
          this._guestMemory("writeGuestStorageText"), out >>> 0, buffer.length, value);
        if (status !== storageStatus.success) return storageFailed(status, length);
        storageRecord(status, length);
        return length;
      },
      storageDelete: (key, keyLen) => {
        if (noStorage()) return storageRecord(storageStatus.notConfigured);
        let used = 0;
        try { used = this._storage.bytes(); }
        catch (error) { return storageRecord(storageIo(error)); }
        this._chargeNative(p.script_storage_work(keyLen >>> 0, 0, used));
        const name = storageKey(key, keyLen);
        if (typeof name === "number") return storageRecord(name);
        try {
          this._storage.remove(name);
          return storageRecord(storageStatus.success);
        } catch (error) { return storageRecord(storageIo(error)); }
      },
      storageClear: () => {
        if (noStorage()) return storageRecord(storageStatus.notConfigured);
        let used = 0;
        try { used = this._storage.bytes(); }
        catch (error) { return storageRecord(storageIo(error)); }
        this._chargeNative(p.script_storage_work(0, 0, used));
        try {
          this._storage.clear();
          return storageRecord(storageStatus.success);
        } catch (error) { return storageRecord(storageIo(error)); }
      },
      storageKeys: (out, capacity) => {
        if (noStorage()) return storageFailed(storageStatus.notConfigured);
        let used = 0;
        try { used = this._storage.bytes(); }
        catch (error) { return storageFailed(storageIo(error)); }
        this._chargeNative(p.script_storage_work(0, 0, used));
        const buffer = storageOut(out, capacity);
        if (typeof buffer === "number") return storageFailed(buffer);
        let keys;
        try { keys = this._storage.keys(); }
        catch (error) { return storageFailed(storageIo(error)); }
        const text = p.storageKeysText(keys);
        const [status, length] = p.writeGuestStorageText(
          this._guestMemory("writeGuestStorageText"), out >>> 0, buffer.length, text);
        if (status !== storageStatus.success) return storageFailed(status, length);
        storageRecord(status, length);
        return length;
      },
      storageFlush: () => {
        if (noStorage()) return storageRecord(storageStatus.notConfigured);
        this._chargeNative(1);
        return storageRecord(storageStatus.success);
      },
      storageStatus: () => { this._chargeNative(1); return this._storageStatus; },
      storageResultLength: () => { this._chargeNative(1); return this._storageResultLength; },
      audioSpectrum: (mode) => {
        this._chargeNative(2048);
        if (mode !== 0 && mode !== 1) {
          this._spectrumCapture = new Float32Array(0);
          return spectrumRecord(spectrumStatus.invalidMode, 0);
        }
        const size = spectrumSizes[mode];
        let capture = null;
        if (typeof this._spectrumProvider === "function") {
          try { capture = this._spectrumProvider(mode); }
          catch { capture = null; }
        }
        // A provider that is absent, throws, or returns the wrong shape is
        // silence — the same answer an idle mix gives.
        if (!(capture instanceof Float32Array) || capture.length !== size) {
          capture = new Float32Array(size);
        } else {
          const lo = mode === 0 ? -1 : 0;
          capture = Float32Array.from(capture, value => Math.max(lo, Math.min(1, value)));
        }
        this._spectrumCapture = capture;
        return spectrumRecord(spectrumStatus.success, size);
      },
      audioSpectrumStatus: () => { this._chargeNative(1); return this._spectrumStatus; },
      audioSpectrumLength: () => { this._chargeNative(1); return this._spectrumResultLength; },
      audioSpectrumRead: (rawOut, rawCapacity) => {
        // Match the native u32 signature: a negative i32 is the same huge
        // capacity there, refused by the memory bound like any oversized one.
        const out = rawOut >>> 0;
        const capacity = rawCapacity >>> 0;
        this._chargeNative(16 + Math.min(capacity, 512) * 32);
        const [status, length] = p.scriptSpectrumRead(this._guestMemory("scriptSpectrumRead"),
          out, capacity, this._spectrumCapture);
        if (status !== spectrumStatus.success) return spectrumFailed(status, length);
        spectrumRecord(status, length);
        return length;
      },
      menuItemAdd: (caption, captionLen, enabled, checked) => {
        this._chargeNative(p.script_menu_work(captionLen >>> 0));
        const text = menuCaption(caption, captionLen);
        if (typeof text === "number") return menuFailed(text);
        if (this._menu.items.length >= MENU_LIMITS.maxItems) return menuFailed(menuStatus.tooManyItems);
        this._menu.items.push({ caption: text, enabled: enabled !== 0, checked: checked !== 0 });
        this._menu.lastStatus = menuStatus.success;
        return this._menu.items.length - 1;
      },
      menuItemSeparator: () => {
        this._chargeNative(p.script_menu_work(0));
        if (this._menu.items.length >= MENU_LIMITS.maxItems) return menuFailed(menuStatus.tooManyItems);
        this._menu.items.push(null);
        this._menu.lastStatus = menuStatus.success;
        return this._menu.items.length - 1;
      },
      menuItemsClear: () => {
        this._chargeNative(p.script_menu_work(0));
        const removed = this._menu.items.length;
        this._menu.items = [];
        this._menu.selection = null;
        this._menu.lastStatus = menuStatus.success;
        return removed;
      },
      menuSelected: () => {
        this._chargeNative(1);
        return this._menu.selection ?? -1;
      },
      menuSelectionConsume: () => {
        this._chargeNative(1);
        const selection = this._menu.selection;
        this._menu.selection = null;
        return selection ?? -1;
      },
      menuItemStatus: () => {
        this._chargeNative(1);
        return this._menu.lastStatus;
      },
      netFetch: (url, urlLen, method, body, bodyLen) => {
        this._chargeNative(p.script_net_work(urlLen >>> 0, bodyLen >>> 0));
        // Shape before grant: a malformed ask explains itself the same
        // way on a granted and an ungranted host, like the native one.
        const text = netUrl(url, urlLen);
        if (typeof text === "number") return netFailed(text);
        if (!this._networkGrant) return netFailed(netStatus.notConfigured);
        const verb = NET_METHODS[method];
        if (verb === undefined) return netFailed(netStatus.invalidRequest);
        const bodyBytes = bodyLen === 0 ? new Uint8Array(0) : dataMemory(body, bodyLen, NET_LIMITS.maxBodyBytes);
        if (typeof bodyBytes === "number") {
          return netFailed(bodyBytes === 5 ? netStatus.invalidRequest : netStatus.invalidMemory);
        }
        if (verb === "GET" && bodyBytes.length > 0) return netFailed(netStatus.invalidRequest);
        if (bodyBytes.length > (this._networkGrant.maxRequestBytes ?? NET_LIMITS.maxBodyBytes)) {
          return netFailed(netStatus.invalidRequest);
        }
        if (this._net.slots.size >= NET_LIMITS.maxRequests || this._net.nextId >= 0xffffffff) {
          return netFailed(netStatus.busy);
        }
        const id = this._net.nextId++;
        this._net.slots.set(id, {
          url: text, method: verb, body: bodyBytes.slice(),
          outcome: null, performing: false, controller: null,
        });
        this._net.lastStatus = netStatus.success;
        return id;
      },
      netFetchStatus: (id) => {
        this._chargeNative(1);
        const slot = this._net.slots.get(id >>> 0);
        if (!slot) return netStatus.missing;
        if (!slot.outcome) return netStatus.pending;
        return slot.outcome.ok ? netStatus.success : slot.outcome.error;
      },
      netFetchLength: (id) => {
        this._chargeNative(1);
        const slot = this._net.slots.get(id >>> 0);
        if (!slot) return netFailed(netStatus.missing);
        if (!slot.outcome) return netFailed(netStatus.pending);
        if (!slot.outcome.ok) return netFailed(slot.outcome.error);
        netRecord(netStatus.success);
        return slot.outcome.bytes.length;
      },
      netFetchRead: (id, out, capacity) => {
        this._chargeNative(p.script_net_read_work(capacity >>> 0));
        const bytes = dataMemory(out, capacity >>> 0, NET_LIMITS.maxResponseBytes);
        if (typeof bytes === "number") {
          return netFailed(bytes === 5 ? netStatus.invalidRequest : netStatus.invalidMemory);
        }
        const slot = this._net.slots.get(id >>> 0);
        if (!slot) return netFailed(netStatus.missing);
        if (!slot.outcome) return netFailed(netStatus.pending);
        if (!slot.outcome.ok) return netFailed(slot.outcome.error);
        if (bytes.length < slot.outcome.bytes.length) return netFailed(netStatus.bufferTooSmall);
        bytes.set(slot.outcome.bytes);
        netRecord(netStatus.success);
        return slot.outcome.bytes.length;
      },
      netFetchDrop: (id) => {
        this._chargeNative(p.script_net_work(0, 0));
        const slot = this._net.slots.get(id >>> 0);
        if (slot?.controller) slot.controller.abort();
        this._net.slots.delete(id >>> 0);
        return netStatus.success;
      },
      netStatus: () => {
        this._chargeNative(1);
        return this._net.lastStatus;
      },
      hostCall: (name, nameLen, body, bodyLen) => {
        this._chargeNative(p.script_host_work(nameLen >>> 0, bodyLen >>> 0));
        const [nameCode, hostName] = guestString(name, nameLen, 128);
        if (nameCode !== 0) return this._hostBridge?.refuse(nameCode === 5
          ? this._statuses.host.invalidRequest
          : nameCode === 8 ? this._statuses.host.invalidUtf8 : this._statuses.host.invalidMemory) ?? -1;
        const bytes = bodyLen === 0 ? new Uint8Array(0) : dataMemory(body, bodyLen, HOST_BRIDGE_LIMITS.maxRequestBytes);
        if (typeof bytes === "number") return this._hostBridge?.refuse(
          bytes === 5 ? this._statuses.host.invalidRequest : this._statuses.host.invalidMemory,
        ) ?? -1;
        if (!this._hostBridge) return -1;
        return this._hostBridge.submit(hostName, bytes);
      },
      hostCallStatus: (id) => {
        this._chargeNative(1);
        return this._hostBridge?.status(id) ?? this._statuses.host.notConfigured;
      },
      hostCallLength: (id) => {
        this._chargeNative(1);
        if (!this._hostBridge) return -1;
        return this._hostBridge.length(id);
      },
      hostCallRead: (id, out, capacity) => {
        this._chargeNative(p.script_host_read_work(capacity >>> 0));
        if (!this._hostBridge) return -1;
        const memory = dataMemory(out, capacity >>> 0, HOST_BRIDGE_LIMITS.maxResponseBytes);
        if (typeof memory === "number") {
          return this._hostBridge.refuse(memory === 5
            ? this._statuses.host.invalidRequest : this._statuses.host.invalidMemory);
        }
        return this._hostBridge.copy(id, memory);
      },
      hostCallDrop: (id) => {
        this._chargeNative(p.script_host_work(0, 0));
        this._hostBridge?.drop(id);
        return this._statuses.host.success;
      },
      hostCallLastStatus: () => {
        this._chargeNative(1);
        return this._hostBridge?.lastStatus() ?? this._statuses.host.notConfigured;
      },
      pointerX: () => this._pointer.inside ? this._pointer.x : -1,
      pointerY: () => this._pointer.inside ? this._pointer.y : -1,
      pointerDown: () => this._pointer.down ? 1 : 0,
      pointerInside: () => this._pointer.inside ? 1 : 0,
      timelinePlay: () => p.play(),
      timelinePause: () => p.pause(),
      // The legacy stage commands, applied as la_script's StageApplier does.
      timelineGotoFrame: (frame) => { p.script_goto_frame(Math.max(0, frame)); },
      timelineGotoLabel: (ptr, len) => {
        const name = read(ptr, len);
        if (name !== null) p.script_goto_label(name);
      },
      createSprite: (x, y) => {
        const handle = this._nextSprite;
        this._nextSprite = (handle + 1) >>> 0;
        this._sprites.set(handle, p.script_create_sprite(x, y));
        return handle;
      },
      destroySprite: (h) => {
        if (p.script_destroy_sprite(this._spriteNode(h))) this._sprites.delete(h >>> 0);
      },
      setFill: (h, ...channels) => {
        const byte = (n) => Math.round(Math.max(0, Math.min(1, n)) * 255);
        const rgba = channels.length === 1 ? channels[0] : (
          byte(channels[0]) << 24 | byte(channels[1]) << 16 | byte(channels[2]) << 8 | byte(channels[3])
        );
        p.set_fill(h >>> 0, rgba >>> 0);
      },
      setText: (h, ptr, len) => {
        const bitmap = p.bitmap_text_target?.(h >>> 0);
        if (bitmap || this._bitmapTextHandles.has(h >>> 0)) {
          this._chargeNative(p.bitmap_text_work(len >>> 0));
          if (p.text_stage_identity() !== this._textStageIdentity) throw new Error("Bitmap text stage disposed");
          if (!bitmap) throw new Error("Invalid bitmap text target");
          if (this._bitmapTextHandles.size >= 1024) {
            this._bitmapTextHandles = new Set(p.bitmap_text_handles());
          }
          this._bitmapTextHandles.add(h >>> 0);
          if (len < 0 || len > 16384 || !this._mem || (ptr >>> 0) + len > this._mem.buffer.byteLength) {
            throw new Error("Bitmap text source/memory limit");
          }
          const result = p.bitmap_text_set_metered(h >>> 0, new Uint8Array(this._mem.buffer, ptr >>> 0, len),
            Number(this._fuel.value > 2_000_000n ? 2_000_000n : this._fuel.value));
          if (result[0] > 0) this._chargeNative(result[0]);
          if (result[1] !== 0) throw new Error(`Bitmap text rejected (status ${result[1]}, byte ${result[2]})`);
          return;
        }
        const text = read(ptr, len);
        if (text !== null) p.set_text(h >>> 0, text);
      },
      setPathData: (h, ptr, len) => {
        this._chargeNative(p.path_data_work(len >>> 0));
        if (p.text_stage_identity() !== this._textStageIdentity) return 8;
        const target = p.path_data_target_status(h >>> 0);
        if (target !== 0) return target;
        if (len < 0) return 7;
        if (len > 16384) return 4;
        if (this._pathPendingUpdates === 256) return 4;
        if (!this._mem || (ptr >>> 0) + len > this._mem.buffer.byteLength) return 7;
        const available = Number(this._fuel.value > 1_000_000n ? 1_000_000n : this._fuel.value);
        const remaining = 4 * 1024 * 1024 - this._pathPendingBytes;
        const result = p.path_data_set_metered(
          h >>> 0, new Uint8Array(this._mem.buffer, ptr >>> 0, len), available, remaining,
        );
        if (result?.length !== 3 ||
            !Number.isInteger(result[0]) || result[0] < 0 || result[0] > available ||
            !Number.isInteger(result[1]) || result[1] < 0 || result[1] > 9 ||
            !Number.isInteger(result[2]) || result[2] < 0 || result[2] > remaining ||
            (result[1] === 0 ? result[2] < 1024 : result[2] !== 0)) {
          throw new Error("Invalid native path data result");
        }
        if (result[0] > 0) this._chargeNative(result[0]);
        if (result[1] === 9) {
          this._fuel.value = -1n;
          throw new Error("Native path work fuel budget exhausted");
        }
        if (result[1] === 0) {
          this._pathPendingUpdates++;
          this._pathPendingBytes += result[2];
          this._pathChanged = true;
        }
        return result[1];
      },
      pathEffectRead: (h, ptr, capacity) => {
        const context = this._pathEffectContext;
        if (!context || (h >>> 0) !== context.handle || context.read) return -1;
        if (capacity < 0 || capacity > 4 * 1024 * 1024 || capacity < context.input.length) return -2;
        if (!this._mem || ptr < 0 || ptr + context.input.length > this._mem.buffer.byteLength) return -3;
        this._chargeNative(64 + context.input.length * 2);
        new Uint8Array(this._mem.buffer, ptr >>> 0, context.input.length).set(context.input);
        context.read = true;
        return context.input.length;
      },
      pathEffectWrite: (h, ptr, len) => {
        const context = this._pathEffectContext;
        if (!context || (h >>> 0) !== context.handle || !context.read || context.output) return -1;
        if (len < 0 || len > 4 * 1024 * 1024) return -2;
        if (!this._mem || ptr < 0 || ptr + len > this._mem.buffer.byteLength) return -3;
        this._chargeNative(64 + len * 2);
        context.output = new Uint8Array(this._mem.buffer, ptr >>> 0, len).slice();
        return 0;
      },
      textSetBBCode: (h, ptr, len) => {
        this._chargeNative(this._pureScript
          ? 1024 + Math.min(len >>> 0, 16384) * 64
          : p.text_bbcode_work(len >>> 0));
        this._textErrorOffset = -1;
        if (this._pureScript) return 7;
        if (p.text_stage_identity() !== this._textStageIdentity) return 8;
        const target = p.text_target_status(h >>> 0);
        if (target !== 0) return target;
        if (len < 0) return 5;
        if (len > 16384) { this._textErrorOffset = 16384; return 4; }
        if (!this._mem || (ptr >>> 0) + len > this._mem.buffer.byteLength) return 5;
        const result = p.text_set_bbcode(h >>> 0, new Uint8Array(this._mem.buffer, ptr >>> 0, len));
        if (result.length !== 2 || !Number.isInteger(result[0]) || result[0] < 0 || result[0] > 8 ||
            !Number.isInteger(result[1]) || result[1] < -1 || result[1] > 16384) {
          throw new Error("Invalid native rich text result");
        }
        this._textErrorOffset = result[1];
        return result[0];
      },
      textErrorOffset: () => { this._chargeNative(1); return this._textErrorOffset; },
      playSound: (ptr, len, gain, looping) => {
        if (!Number.isFinite(gain) || gain < 0) return;
        const sound = read(ptr, len);
        if (!sound) return;
        p.play_sound(sound, gain, looping !== 0);
        this._drainSoundRequests();
      },
      playSoundEx: (ptr, len, gain, looping, pitch, pan, fade) => soundControl(ptr, len, gain, looping, pitch, pan, fade, false),
      // ABI 54: generated audio into the page's bounded sink, as the native
      // host's `la.pushAudio`: a bad count or range traps, no sink pushes nothing.
      audioRate: () => {
        this._chargeNative(1);
        return this._audioSink ? Math.min(this._audioSink.rate(), 0x7fffffff) | 0 : 0;
      },
      queuedAudio: () => {
        this._chargeNative(1);
        return this._audioSink ? Math.min(this._audioSink.queued(), 0x7fffffff) | 0 : 0;
      },
      pushAudio: (ptr, frames) => {
        // The bound and the charge are la-script's, asked of the Player like
        // every other native-work number (CQ72), so neither is restated here.
        if (typeof p.pcm_max_push_frames !== "function") {
          throw new Error("Player build lacks generated audio; rebuild the Player wasm with this script host");
        }
        const max = p.pcm_max_push_frames();
        if (!Number.isInteger(frames) || frames < 0 || frames > max) {
          throw new Error(`pushAudio frames must be 0..=${max}`);
        }
        this._chargeNative(p.pcm_push_work(frames));
        const start = ptr >>> 0, end = start + frames * 8;
        if (!this._mem || end > this._mem.buffer.byteLength) throw new Error("pushAudio reads past guest memory");
        if (!this._audioSink) return 0;
        const accepted = this._audioSink.push(new Float32Array(this._mem.buffer.slice(start, end)));
        return Math.max(0, Math.min(frames, accepted | 0));
      },
      // ABI 55: a browser page opens no MIDI port, so a message that the native
      // host would carry answers 0 here and one that it refuses traps the same
      // (crates/la-script/src/midi.rs; web/midi-imports.test.mjs holds both).
      sendMidi: (ptr, len, delay) => {
        this._chargeNative(32);
        if (!(delay >= 0 && delay <= Math.fround(0.1))) throw new Error("sendMidi delay must be 0..=0.1 seconds");
        const start = ptr >>> 0;
        const held = len >= 1 && len <= 3 && this._mem && start + len <= this._mem.buffer.byteLength;
        const [status, ...data] = held ? new Uint8Array(this._mem.buffer, start, len) : [0];
        const length = status >= 0xc0 && status <= 0xdf ? 2 : status >= 0x80 && status <= 0xef ? 3
          : status === 0xfa || status === 0xfc ? 1 : 0;
        if (length !== len || length === 0 || data.some(byte => byte > 0x7f)) {
          throw new Error("sendMidi needs one channel, start or stop message");
        }
        return 0;
      },
      updateSound: (ptr, len, gain, pitch, pan, fade) => soundControl(ptr, len, gain, 0, pitch, pan, fade, true),
      stopSound: (ptr, len) => {
        const sound = read(ptr, len);
        if (sound === null) return;
        p.stop_sound(sound);
        this._drainSoundRequests();
      },
      getText: (h, ptr, capacity) => {
        if (capacity < 0 || !this._mem) return 0;
        // One handle-based read in Rust: it reaches the widget runtime, so an
        // unnamed `<mx:TextInput>` no longer depends on a JSON `semantic_nodes`
        // round trip and an id that scene never declared (CQ72).
        const value = p.get_text(h >>> 0);
        return write(ptr, value, capacity);
      },
      // Like native read_string: an out-of-range, negative-length or non-UTF-8
      // name (a leading BOM included) is a miss, never a trap.
      getSpriteByName: (ptr, len) => {
        const name = read(ptr, len);
        return name === null ? 0xffffffff : p.handle_of(name);
      },
      getPart: (parent, ptr, len) => {
        const name = read(ptr, len);
        return name === null ? 0xffffffff : p.part_of(parent >>> 0, name);
      },
      keyDown: (code) => (this._held.has(code) ? 1 : 0),
      getX: (h) => this._transformState(h).x,
      getY: (h) => this._transformState(h).y,
      setX: (h, x) => { this._transformState(h).x = x; this._dirtyTransforms.add(h); },
      setY: (h, y) => { this._transformState(h).y = y; this._dirtyTransforms.add(h); },
      setVisible: (h, v) => { if (p.has_node(h >>> 0)) p.set_visible(h >>> 0, v !== 0); },
      setScale: (h, sx, sy) => {
        const t = this._transformState(h);
        t.sx = sx;
        t.sy = sy;
        this._dirtyTransforms.add(h);
      },
      setRotation: (h, r) => {
        this._transformState(h).rotation = r;
        this._dirtyTransforms.add(h);
      },
      setAlpha: (h, a) => { if (p.has_node(h >>> 0)) p.set_alpha(h >>> 0, a); },
      tweenTo: (h, prop, to, durationFrames, easing = 0) => {
        if (!p.has_node(h >>> 0)) return;
        this._flushPendingTransforms();
        p.script_tween_to(h >>> 0, Math.max(0, prop), to, Math.max(0, durationFrames), Math.max(0, easing));
      },
    };
    // Preserve earlier ABI 9 modules; both spellings are queued status-returning requests.
    const yarnInputs = (ranges, run, failure) => {
      const values = [];
      for (const [ptr, len, max] of ranges) {
        const bytes = dataMemory(ptr, len, max);
        if (typeof bytes === "number") {
          const status = p.yarn_reject(bytes === 5 ? 4 : 12, 0);
          return failure === undefined ? status : failure;
        }
        values.push(bytes);
      }
      return run(values);
    };
    Object.assign(bridge, {
      yarnCreate: (ptr, len, version) => {
        this._chargeNative(p.yarn_work(0, len >>> 0));
        return yarnInputs([[ptr, len, 65536]], ([source]) => p.yarn_create(source, version >>> 0), -1);
      },
      yarnControl: (h, op, token, index, ptr, len) => {
        this._chargeNative(p.yarn_work(1, op >>> 0));
        return yarnInputs([[ptr, len, 128]], ([name]) => p.yarn_control(h >>> 0, op >>> 0, token >>> 0, index >>> 0, name));
      },
      yarnRun: h => { this._chargeNative(p.yarn_work(2, 0)); return p.yarn_run(h >>> 0); },
      yarnSet: (h, np, nn, kind, vp, vn) => {
        this._chargeNative(p.yarn_work(1, 0));
        return yarnInputs([[np, nn, 128], [vp, vn, 4096]], ([name, value]) => p.yarn_set(h >>> 0, name, kind >>> 0, value));
      },
      // The packet header decode, the transport rejection and the guest
      // write are the Player's, so no transport framing lives here (S20-43).
      yarnRead: (h, field, index, np, nn, out, cap) => {
        this._chargeNative(p.yarn_work(3, field >>> 0));
        return p.scriptYarnRead(this._guestMemory("scriptYarnRead"), h >>> 0, field >>> 0,
          index >>> 0, Uint32Array.of(np >>> 0, nn >>> 0, out >>> 0, cap >>> 0));
      },
      yarnStatus: () => { this._chargeNative(p.yarn_work(4, 0)); return p.yarn_status(); },
      yarnLength: () => { this._chargeNative(p.yarn_work(4, 0)); return p.yarn_length(); },
    });
    // Named object timers cross as `(ptr, len)` guest bytes: the Player hands
    // them to la-script's timer family, which decodes the name and records the
    // miss status, so no decoder or magic-code remap lives here (CQ72).
    const objectTimerName = (method, h, ptr, len, ...args) => {
      this._chargeNative(p.object_timer_work());
      return p[method](this._guestMemory(method), h >>> 0, ptr >>> 0, len, ...args);
    };
    Object.assign(bridge, {
      objectTimerConfigure: capacity => { this._chargeNative(p.object_timer_work()); return p.object_timer_configure(capacity); },
      objectTimerReset: (h, ptr, len, seconds) => objectTimerName("object_timer_reset", h, ptr, len, seconds),
      objectTimerPause: (h, ptr, len) => objectTimerName("object_timer_pause", h, ptr, len),
      objectTimerResume: (h, ptr, len) => objectTimerName("object_timer_resume", h, ptr, len),
      objectTimerRemove: (h, ptr, len) => objectTimerName("object_timer_remove", h, ptr, len),
      objectTimerValue: (h, ptr, len) => objectTimerName("object_timer_value", h, ptr, len),
      objectTimerPaused: (h, ptr, len) => objectTimerName("object_timer_paused", h, ptr, len),
      objectTimerExists: (h, ptr, len) => objectTimerName("object_timer_exists", h, ptr, len),
      objectTimerCount: () => { this._chargeNative(p.object_timer_work()); return p.object_timer_count(); },
      objectTimerStatus: () => { this._chargeNative(p.object_timer_work()); return p.object_timer_status(); },
    });
    const objectDataPath = (method, h, ptr, len, operation, args = [], failure) => {
      this._chargeNative(p.script_object_data_work(h >>> 0, len >>> 0, 0, operation));
      const path = dataMemory(ptr, len, 256, true);
      if (typeof path === "number") {
        const status = p.script_object_data_reject(path);
        return failure === undefined ? status : failure;
      }
      return p[method](h >>> 0, path, ...args);
    };
    const objectDataValue = (method, h, ptr, len, value, valueLen, compare = false) => {
      this._chargeNative(p.script_object_data_work(h >>> 0, len >>> 0, valueLen >>> 0, compare ? 0 : 1));
      const path = dataMemory(ptr, len, 256, true);
      if (typeof path === "number") {
        const status = p.script_object_data_reject(path);
        return compare ? -1 : status;
      }
      const bytes = dataMemory(value, valueLen, 65536, true);
      if (typeof bytes === "number") {
        const status = p.script_object_data_reject(bytes);
        return compare ? -1 : status;
      }
      return p[method](h >>> 0, path, bytes);
    };
    Object.assign(bridge, {
      objectDataConfigure: (h, ptr, len) => objectDataPath("script_object_data_configure", h, ptr, len, 2),
      objectDataCopy: (source, destination) => {
        this._chargeNative(p.script_object_data_copy_work(source >>> 0, destination >>> 0));
        return p.script_object_data_copy(source >>> 0, destination >>> 0);
      },
      objectDataReset: h => {
        this._chargeNative(p.script_object_data_work(h >>> 0, 0, 0, 1));
        return p.script_object_data_reset(h >>> 0);
      },
      objectDataRelease: h => {
        this._chargeNative(p.script_object_data_work(h >>> 0, 0, 0, 1));
        return p.script_object_data_release(h >>> 0);
      },
      objectDataBind: (h, ptr, len, property) => objectDataPath("script_object_data_bind", h, ptr, len, 3, [property >>> 0]),
      objectDataNumber: (h, ptr, len) => objectDataPath("script_object_data_number", h, ptr, len, 0, [], NaN),
      objectDataBoolean: (h, ptr, len) => objectDataPath("script_object_data_boolean", h, ptr, len, 0, [], -1),
      objectDataSetNumber: (h, ptr, len, value) => objectDataPath("script_object_data_set_number", h, ptr, len, 1, [value]),
      objectDataSetBoolean: (h, ptr, len, value) => objectDataPath("script_object_data_set_boolean", h, ptr, len, 1, [value]),
      objectDataSetString: (h, ptr, len, value, size) => objectDataValue("script_object_data_set_string", h, ptr, len, value, size),
      objectDataWriteJson: (h, ptr, len, value, size) => objectDataValue("script_object_data_write_json", h, ptr, len, value, size),
      objectDataStringEquals: (h, ptr, len, value, size) => objectDataValue("script_object_data_string_equals", h, ptr, len, value, size, true),
      objectDataReadJson: (h, ptr, len, out, capacity) => {
        this._chargeNative(p.script_object_data_work(h >>> 0, len >>> 0, capacity >>> 0, 1));
        const path = dataMemory(ptr, len, 256, true);
        if (typeof path === "number") { p.script_object_data_reject(path); return -1; }
        const output = dataMemory(out, capacity, 65536);
        if (typeof output === "number") { p.script_object_data_reject(output); return -1; }
        const bytes = p.script_object_data_read_json(h >>> 0, path, capacity >>> 0);
        if (p.script_object_data_status() !== 0) return -1;
        output.set(bytes);
        return bytes.length;
      },
      objectDataRevision: h => { this._chargeNative(8193); return p.script_object_data_revision(h >>> 0); },
      objectDataCount: () => { this._chargeNative(8193); return p.script_object_data_count(); },
      objectDataStatus: () => { this._chargeNative(8193); return p.script_object_data_status(); },
      objectDataResultLength: () => { this._chargeNative(8193); return p.script_object_data_result_length(); },
      // The text family reads and writes guest memory in Rust now: the driver
      // in la_script::text_tools owns the wire format, so the host only charges
      // and forwards the buffer (CQ72).
      textTransform: (op, ptr, len, start, count, out, capacity) => {
        this._chargeNative(p.script_text_work(len >>> 0, 0, 0));
        return p.script_text_transform(this._guestMemory("script_text_transform"), op >>> 0,
          Uint32Array.of(ptr >>> 0, len >>> 0, start >>> 0, count >>> 0, out >>> 0, capacity >>> 0));
      },
      textReplace: (ptr, len, np, nn, rp, rn, out, capacity) => {
        this._chargeNative(p.script_text_work(len >>> 0, nn >>> 0, rn >>> 0));
        return p.script_text_replace(this._guestMemory("script_text_replace"),
          Uint32Array.of(ptr >>> 0, len >>> 0, np >>> 0, nn >>> 0, rp >>> 0, rn >>> 0, out >>> 0, capacity >>> 0));
      },
      textLength: (ptr, len) => {
        this._chargeNative(p.script_text_work(len >>> 0, 0, 0));
        return p.script_text_length(this._guestMemory("script_text_length"), ptr >>> 0, len >>> 0);
      },
      textFind: (ptr, len, np, nn, start) => {
        this._chargeNative(p.script_text_work(len >>> 0, nn >>> 0, 0));
        return p.script_text_find(this._guestMemory("script_text_find"),
          Uint32Array.of(ptr >>> 0, len >>> 0, np >>> 0, nn >>> 0, start >>> 0));
      },
      textToNumber: (ptr, len, out) => {
        this._chargeNative(p.script_text_work(len >>> 0, 0, 0));
        return p.script_text_to_number(this._guestMemory("script_text_to_number"),
          ptr >>> 0, len >>> 0, out >>> 0);
      },
      textFromNumber: (value, digits, out, capacity) => {
        this._chargeNative(p.script_text_work(0, 0, 0));
        return p.script_text_from_number(this._guestMemory("script_text_from_number"),
          value, digits, out >>> 0, capacity >>> 0);
      },
      // Embedded pages are a desktop-host surface: the Tauri Player owns the
      // child webviews and implements these in Rust. A browser embed has no
      // webviews, so it accepts a bundle that calls the ABI and does nothing;
      // the two result-returning calls answer 0, meaning "no result id".
      la_webframe_navigate: () => {},
      la_webframe_post_message: () => {},
      la_webframe_execute_js: () => 0,
      la_webframe_capture_screenshot: () => 0,
      la_webframe_reload: () => {},
      la_webframe_go_back: () => {},
      la_webframe_go_forward: () => {},
      la_webframe_set_devtools: () => {},
      la_webframe_open_devtools: () => {},
      la_webframe_set_zoom: () => {},
    });
    // Preserve earlier ABI 9 modules; both spellings are queued status-returning requests.
    bridge.objectSpawn = bridge.objectRequestSpawn;
    bridge.objectDestroy = bridge.objectRequestDestroy;
    const missing = LA_IMPORTS.filter(({ name }) => !Object.hasOwn(bridge, name));
    const extra = Object.keys(bridge).filter((name) => !laImportContract(name));
    if (missing.length || extra.length) {
      throw new Error(
        `LittleScript host import table drift: missing=${missing.map(({ name }) => name).join(",")} extra=${extra.join(",")}`,
      );
    }
    // Pure extensions run inside an engine borrow. Only host-owned input is
    // safe to read there; even a Player getter would re-enter wasm-bindgen.
    // Storage reads touch no scene state (matching the native host); the
    // write side stays excluded and keeps throwing.
    const pure = new Set(LA_PURE_IMPORTS);
    return Object.fromEntries(Object.entries(bridge).map(([name, fn]) => [name, (...args) => {
      if (this._disposed) throw new Error("LittleScript host is disposed");
      if (this._pureScript && this._pureSceneRead && SCENE_READ_IMPORTS.has(name)) {
        return this._pureSceneRead(name, args, this._mem, work => this._chargeNative(work));
      }
      if (this._pureScript && !pure.has(name)) {
        throw new Error(`Pure LittleScript extension cannot call la.${name}`);
      }
      if (SPRITE_HANDLE_IMPORTS.has(name)) args[0] = this._spriteNode(args[0]);
      return fn(...args);
    }]));
  }

  /** A createSprite handle's node, or any other handle unchanged. */
  _spriteNode(h) {
    h >>>= 0;
    return h >= 0x80000000 ? this._sprites.get(h) ?? 0xffffffff : h;
  }

  _transformState(h) {
    let t = this._transform.get(h);
    if (!t) {
      if (!this.player.has_node(h >>> 0)) return { x: 0, y: 0, sx: 1, sy: 1, rotation: 0 };
      t = {
        x: this.player.get_x(h),
        y: this.player.get_y(h),
        sx: this.player.get_scale_x(h),
        sy: this.player.get_scale_y(h),
        rotation: this.player.get_rotation(h),
      };
      this._transform.set(h, t);
    }
    return t;
  }

  _flushObjects() {
    if (!this._objectRequests) return false;
    this._objectRequests = false;
    return this.player.flush_objects();
  }

  _flushPins() {
    this._pinRequests = false;
    return typeof this.player.flush_pins === "function" ? this.player.flush_pins() : false;
  }

  _flushPendingTransforms() {
    const p = this.player;
    for (const h of this._dirtyTransforms) {
      if (!p.has_node(h >>> 0)) continue;
      const t = this._transform.get(h);
      if (t) p.set_transform(h, t.x, t.y, t.sx, t.sy, t.rotation);
    }
    this._dirtyTransforms.clear();
    this._transform.clear(); // The timeline/seek/host may have changed the live pose.
  }
}
