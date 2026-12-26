import { GAME_SCRIPT_BUDGETS, ScriptHost } from "./script-host.js";
import { createMediaHost } from "./media.js";
import { hostClockLimits, hostPump, makeFrameClock, sessionPump } from "./realtime.js";
import { createFramePump } from "./frame-pump.js";
import { bindDataStorage, createDataStore, journalStorage, validateDataStorageOptions } from "./data-storage.js";
import { bindNetwork, validateNetworkOptions } from "./network.js";
import { validateHostOptions } from "./host-bridge.js";
import { createPointerLock } from "./pointer-lock.js";
import { componentInputCommand, composeCommand, createLedger, dataCommand, INVALIDATION_CODES, isValidInvalidationCode, labRevision, parseSnapshot, SNAPSHOT_LIMITS, validateCommand, validateComponentNames } from "./session-state.js";
import { createSessionBindings, scriptKeySlot } from "./session-bindings.js";
import { readOnlyScriptExports } from "./script-queries.js";
import { canvasDisplayed, canvasLogicalSize, resizeCanvas } from "./canvas-resize.js";
import { BROWSER_FEATURE_CHECKS, browserFeatureGaps, isPreparedFile } from "./load-checks.js";

import { KEY_ROWS, keySlot } from "./key-codes.js";

// The one DOM-keyCode table, generated into `key-codes.js` from
// `crates/la-ffi/src/script.rs` and shared with the desktop player and the
// React runtime. This host used to keep seven names and a `Key[A-Z]`/`Digit[0-9]`
// regex of its own, so it never held `Tab`, `Home`, `Delete`, a function key
// or punctuation at all (S13-07). No row has slot `0`.
const slotNames = new Map();
for (const row of KEY_ROWS) if (!slotNames.has(row.slot)) slotNames.set(row.slot, row.key);
// A number is an already-resolved slot; a string is a `KeyboardEvent.code`.
const keyCode = (code) => typeof code === "number" ? code : keySlot({ code }) ?? NaN;
// The media host of a session whose own host decodes and plays (`skipMedia`).
const NO_MEDIA = Object.freeze({ load: async () => {}, sync() {}, soundRequests() {}, setMuted() {}, dispose() {} });
/**
 * The `key` a held slot reports back to a declarative listener. This host used
 * to reverse-map its own seven names and fall through to
 * `String.fromCharCode`, so `Delete` read as a character and `0` read as `"\0"`;
 * now a slot names the row that owns it, and slot `0` — which no row owns —
 * names nothing, which is also what `setKey` refuses on.
 */
export const scriptKeyName = (slot) => slotNames.get(slot);

export { GAME_SCRIPT_BUDGETS, scriptKeySlot };
let initializing;
// The Player module's linear memory, kept from its initialization: a profiling
// host asks how much it holds (`session.memoryUse()`).
let playerMemory = null;

async function defaultLoadPlayer() {
  initializing ??= import("./pkg/la_player.js").then(async (module) => {
    playerMemory = (await module.default())?.memory ?? null;
    return module;
  }).catch((error) => { initializing = null; throw error; });
  return initializing;
}

export { defaultLoadPlayer as loadLaxPlayer };

const retainedLabSources = new WeakMap();
function copyLabBytes(value) {
  const bytes = new Uint8Array(value);
  // A buffer constructor creates a view; array/typed-array constructors copy.
  return bytes.buffer === value ? bytes.slice() : bytes;
}

/** @internal Copy once for hosts that retain a LAB across session lifetimes. */
export function retainLabSource(value) {
  const bytes = copyLabBytes(value);
  const source = Object.freeze({ byteLength: bytes.byteLength, copy: () => new Uint8Array(bytes) });
  retainedLabSources.set(source, { bytes, revision: null });
  return source;
}

export { BROWSER_FEATURE_CHECKS, browserFeatureGaps, INVALIDATION_CODES, isPreparedFile };

/** @typedef {Pick<import("./script-host.js").ScriptHostOptions, "workerModules" | "workerFactory" | "budgets">} LaxSessionScriptOptions */

/**
 * Open one paused LAB playback instance that follows nothing of the page and
 * presents nothing of its own: the core under {@link createLaxSession}, for a host
 * with a frame loop and input of its own. Answers `{ session, attach, start }`.
 * `attach` has one call for each part of the page the session can follow
 * (session-bindings.js), and `start` runs a `sessionPump`.
 */
export async function openLaxSession(canvas, bytes, {
  onError = console.error, onEvent, onMachineReport, onComponentLifecycle, onComponentOutput, onFrame, onSnapshotInvalidated, onReplayFrame, replayPace, loadPlayer = defaultLoadPlayer,
  storage,
  network,
  host,
  hostProfile,
  // The host's live-server grant (ADR-058, `liveGrant` in live-stream.js):
  // without it no `stream=` clip is watched and no broadcast is published.
  live,
  // The lobby room the page joined, `{ lobby, iceServers? }` (live-peers.js):
  // without it no `peer=` clip is shown and no broadcast goes to peers.
  peers,
  pointerLock = false,
  snapshot,
  globalScope,
  // Who turns the frames: `sessionPump` runs this session's own loop, and
  // `hostPump` leaves the drains and the presentation to the host.
  pump: makePump = hostPump,
  // A scene its host steps frame by frame, `{ seed }` (frame-session.js).
  frameDriven,
  openUrls = [],
  scriptOptions = /** @type {LaxSessionScriptOptions} */ ({}),
  skipScript = false,
  // The host has a media host of its own, with its own grants. A second one here would
  // refuse the streams and broadcasts it granted, and ask for each camera again.
  skipMedia = false,
} = {}) {
  const preparedInput = isPreparedFile(bytes) ? bytes : null;
  let prepared = null;
  const releasePrepared = () => {
    if (!prepared) return;
    prepared.free();
    prepared = null;
  };
  const source = preparedInput ? null : retainedLabSources.get(bytes);
  if (!preparedInput) bytes = source ? source.bytes : copyLabBytes(bytes);
  let revision = null, identityError;
  try {
    if (preparedInput) revision = preparedInput.revision();
    else if (source) {
      source.revision ??= labRevision(bytes).catch((error) => { source.revision = null; throw error; });
      revision = await source.revision;
    } else revision = await labRevision(bytes);
  }
  catch (error) {
    if (snapshot !== undefined) {
      releasePrepared();
      throw error;
    }
    identityError = error.message;
  }
  let saved;
  try {
    // Read before the Player loads; only ticks wait for its frame limit.
    saved = snapshot === undefined ? null : parseSnapshot(snapshot, revision, Infinity);
  } catch (error) {
    releasePrepared();
    throw error;
  }
  let replaying = Boolean(saved);
  // Copy grants before allocating a native renderer; storage access stays lazy.
  const storageGrant = storage === undefined ? null : validateDataStorageOptions(storage);
  const networkGrant = network === undefined ? null : validateNetworkOptions(network);
  const hostGrant = host === undefined ? null : validateHostOptions(host);
  if (hostProfile !== undefined && (!hostProfile || typeof hostProfile !== "object" || Array.isArray(hostProfile))) throw new TypeError("Expected hostProfile to be an object");
  if (typeof pointerLock !== "boolean") throw new TypeError("Expected a boolean pointerLock host grant");
  if (!Array.isArray(openUrls) || openUrls.some(pattern => typeof pattern !== "string" || !pattern.trim())) {
    throw new TypeError("Expected openUrls to be an array of host patterns");
  }
  if (replayPace !== undefined && typeof replayPace !== "function") throw new TypeError("Expected replayPace to be a function");
  if (frameDriven !== undefined) {
    if (!Number.isSafeInteger(frameDriven?.seed)) throw new TypeError("Expected frameDriven to carry an integer seed");
    if (snapshot !== undefined) throw new TypeError("A frame-driven session cannot start from a snapshot");
  }
  if (!scriptOptions || typeof scriptOptions !== "object" || Array.isArray(scriptOptions)) {
    throw new TypeError("Expected a scriptOptions object");
  }
  prepared = preparedInput?.clone() ?? null;
  let module;
  try {
    module = await loadPlayer();
  } catch (error) {
    releasePrepared();
    throw error;
  }
  let Player, GlobalDataScope, readOnlyQueries, browser, storageStore, scriptStorage, player, ownedScope, scope, clockLimits, maxFrameSec;
  try {
    ({ Player, GlobalDataScope, readOnlyQueries } = module);
    browser = canvas.ownerDocument?.defaultView ?? globalThis;
    // One store behind the script host and the session's own storage API, so a
    // script and the embedder see the same keys; the script's calls go through
    // `journalStorage`, which keeps what they answered for a replay.
    storageStore = storageGrant === null
      ? null
      : createDataStore(storageGrant.namespace, storageGrant.backend ?? (() => browser.localStorage));
    player = new Player(canvas);
    clockLimits = hostClockLimits(player);
    ({ maxFrameSec } = clockLimits);
    for (const command of saved?.commands ?? []) if (command[0] === "tick") validateCommand(command, maxFrameSec);
    ownedScope = globalScope === undefined && typeof GlobalDataScope === "function"
      ? new GlobalDataScope() : null;
    scope = globalScope ?? ownedScope;
  } catch (error) {
    ownedScope?.free?.();
    player?.free?.();
    releasePrepared();
    throw error;
  }
  const ledger = createLedger(revision, maxFrameSec, { onInvalidate: (info) => { if (!replaying) onSnapshotInvalidated?.(info); } });
  scriptStorage = journalStorage(ledger, storageStore, { saved, grant: storageGrant, backend: () => browser.localStorage });
  if (identityError) ledger.invalidate(identityError, INVALIDATION_CODES.IDENTITY_UNAVAILABLE);
  let tracksGlobals = false, globalToken = null;
  const rememberGlobals = () => {
    if (tracksGlobals && !disposed && !disposing) globalToken = player.global_data_token();
  };
  const recordGlobals = (command) => {
    try { ledger.record([command, player.global_data_snapshot()]); }
    catch (error) { ledger.invalidate(`Native global checkpoint is unavailable: ${error?.message ?? error}`, INVALIDATION_CODES.GLOBAL_CHECKPOINT_UNAVAILABLE); }
  };
  const syncGlobals = () => {
    if (disposed || !tracksGlobals || replaying || ledger.reason) return;
    const token = player.global_data_token();
    if (token !== globalToken) {
      recordGlobals("globalState");
      globalToken = token;
    }
  };
  const held = new Set();
  const gamepadButtons = new Set(), gamepadAxes = new Map();
  const touches = new Map();
  const pointer = { x: -1, y: -1, down: false, inside: false };
  let script, media, loaded = false, disposed = false, disposing = false, paused = true, accumulated = 0, replayFrame = 0, replayStepIsTick = false;
  const frameClock = makeFrameClock({ ...clockLimits, fps: () => player.fps() });
  let failed = false, unlockAudio = () => {}, session;
  let scriptQueries = new Set();
  let networkHost, pointerLockHost;
  // What the host attached of the page (session-bindings.js).
  const bound = { pausesOnBlur: false };
  const listeners = [];
  // Fetches requested by the player, so dispose can abort work whose answer
  // would only be thrown away (and would keep the page's network busy).
  const imageFetchControllers = new Set();
  const on = (target, event, callback, capture = false) => {
    const listener = (value) => {
      try { callback(value); } catch (error) { fail(error); }
    };
    target.addEventListener(event, listener, capture);
    listeners.push(() => target.removeEventListener(event, listener, capture));
  };
  const report = (error) => { if (!replaying) onError(error instanceof Error ? error : new Error(String(error))); };
  const gamepadButton = (index, pressed) => {
    if (pressed) gamepadButtons.add(index); else gamepadButtons.delete(index);
    const result = player.gamepad_button(index, pressed);
    if (!failed && typeof script?.instance.exports.onGamepadButton === "function") {
      script.call("onGamepadButton", index, pressed ? 1 : 0);
    }
    return result;
  };
  const gamepadAxis = (index, value) => {
    if (value === 0) gamepadAxes.delete(index); else gamepadAxes.set(index, value);
    const result = player.gamepad_axis(index, value);
    if (!failed && typeof script?.instance.exports.onGamepadAxis === "function") {
      script.call("onGamepadAxis", index, value);
    }
    return result;
  };
  const touch = (id, x, y, pressed) => {
    if (pressed) touches.set(id, { x, y }); else touches.delete(id);
    if (!failed && typeof script?.instance.exports.onTouch === "function") {
      return script.call("onTouch", id, x, y, pressed ? 1 : 0);
    }
  };
  // A press that ends without a release, because the platform cancelled it or the
  // page lost focus, reaches the scene as a cancel: no up or click listener runs, no
  // drop is accepted and a drag snaps back home (`Player::pointer_cancel`).
  const cancelPress = () => {
    if (!pointer.down) return;
    pointer.down = false;
    player.pointer_cancel();
  };
  // Stop following the pointer that holds the press and hand its capture back.
  const dropPointerCapture = () => bound.pointer?.dropCapture();
  const release = () => {
    for (const code of held) player.key_up(scriptKeyName(code));
    held.clear();
    cancelPress();
    Object.assign(pointer, { x: -1, y: -1, down: false, inside: false });
    player.pointer_move(-1, -1);
    for (const index of [...gamepadButtons]) gamepadButton(index, false);
    for (const index of [...gamepadAxes.keys()]) gamepadAxis(index, 0);
    for (const [id, { x, y }] of [...touches]) touch(id, x, y, false);
  };
  const pause = () => {
    if (disposed) return;
    // A paused session holding nothing has nothing to release: every blur of a
    // paused page lands here, and must not settle and redraw each time.
    const idle = paused && !held.size && !pointer.down && !pointer.inside &&
      !gamepadButtons.size && !gamepadAxes.size && !touches.size;
    syncGlobals();
    ledger.record(["pause"]);
    paused = true;
    pump.cancel();
    frameClock.reset();
    accumulated = 0;
    try {
      dropPointerCapture();
      if (!replaying) pointerLockHost?.suspend();
      bound.gamepad?.releaseHeld();
      bound.touch?.clear();
      release();
      if (!failed) {
        flush();
        if (media) pump.turn(sync);
      }
    }
    catch (error) { failed = true; report(error); throw error; }
    finally {
      // A failed scene can no longer stop its broadcast or let go of its camera, so
      // its media ends with it, before anything the Player may refuse now.
      if (failed) media?.dispose();
      if (!disposed) {
        player.pause();
        if (!replaying && !failed) media?.sync(true);
        rememberGlobals();
      }
    }
    // Releasing what was held is input too: settle it and present the frame the
    // scene is now paused on. A session still loading has no frame to present.
    if (!idle && session && !failed && !disposed && !disposing && !replaying) action(() => {});
    schedule();
  };
  const dispose = () => {
    if (disposed || disposing) return;
    disposing = true;
    try {
      bound.resize?.dispose();
      if (loaded) pause();
    } finally {
      disposed = true;
      networkHost?.dispose();
      pointerLockHost?.dispose();
      try {
        if (loaded && typeof player.finish_component_lifecycle_json === "function") {
          const events = JSON.parse(player.finish_component_lifecycle_json());
          for (const event of events) if (!replaying) onComponentLifecycle?.(event);
        }
      } finally {
        for (const controller of imageFetchControllers) controller.abort();
        imageFetchControllers.clear();
        listeners.splice(0).forEach((remove) => remove());
        bound.pointer?.dispose();
        bound.text?.dispose();
        bound.accessibility?.dispose();
        bound.touch?.dispose();
        bound.wheel?.dispose();
        bound.motion?.dispose();
        script?.dispose();
        media?.dispose();
        player.free();
        if (ownedScope) {
          try { ownedScope.dispose(); } finally { ownedScope.free(); }
        }
      }
    }
  };
  const fail = (error) => {
    if (disposed || failed) return;
    failed = true;
    bound.resize?.dispose();
    try { pause(); } finally {
      // `pause` reads the Player first, and may not reach the media of a failed one.
      try { media?.dispose(); } finally { report(error); }
    }
  };
  // A scene-authored image `src` is the third browser fetch this host makes, so
  // it answers through the same bounded one as `mx:Data` and LittleScript
  // `netFetch`: the session's grant decides the URL before any request leaves,
  // the image ceiling caps the body, and the grant's deadline and `maxConcurrent`
  // bound the wire. The runtime drops a drained request it never hears about
  // again (crates/la-media/src/image_fetch.rs:63), so every drained request is
  // answered here — over-cap slots wait in `imageFetchQueue` rather than being
  // refused, and an off-grant `src` completes as an error, which reaches the
  // scene's `warnings` the way a refused decode does.
  const imageFetchQueue = [];
  const imageFetchSlots = new Set();
  const answerImageFetch = (request, result) => { if (!disposed) player.completeImageFetch(request.id, result); };
  const refuseImageFetch = (request, reason) => answerImageFetch(request, { ok: false, error: reason });
  const startImageFetch = (request) => {
    const controller = new AbortController();
    const slot = { controller };
    imageFetchControllers.add(controller);
    imageFetchSlots.add(slot);
    networkGrant.fetchImageBytes(request.url, { signal: controller.signal })
      .then((bytes) => answerImageFetch(request, bytes))
      .catch((error) => {
        if (!disposed && error?.name !== "AbortError") {
          refuseImageFetch(request, error instanceof Error ? error.message : String(error));
        }
      })
      .finally(() => {
        imageFetchSlots.delete(slot);
        imageFetchControllers.delete(controller);
        pumpImageFetches();
      });
  };
  function pumpImageFetches() {
    // Aborting a controller in `dispose` runs that fetch's `.finally`, which
    // lands here, so this is where a disposed session has to stop its queue:
    // a request started after dispose is a real download whose answer has
    // nowhere to go, because the player it would be answered into is freed.
    if (disposed) { imageFetchQueue.length = 0; return; }
    while (imageFetchQueue.length && imageFetchSlots.size < networkGrant.maxConcurrent) {
      startImageFetch(imageFetchQueue.shift());
    }
  }
  const queueImageFetch = (request) => {
    // No `network` option means no grant, and a grant is what lets a scene URL
    // reach the wire at all; the ceiling is the granted path's, not a fallback.
    if (networkGrant === null) {
      refuseImageFetch(request, `Image src has no network grant: ${request.url}`);
      return;
    }
    imageFetchQueue.push(request);
    pumpImageFetches();
  };
  const flush = () => { if (script) script.flush(); else player.script_data_flush?.(); };
  // No time passes while paused, but an input still has to reach the bindings,
  // state machines and layout that a tick resolves: the zero-time tick the
  // desktop Player runs (ADR-005 clause 2). It is journaled, so a replay
  // settles where the live session did and an older journal settles nowhere.
  const settle = () => {
    ledger.record(["settle"]);
    // A scripted scene settles through its host, which forwards the collisions
    // the tick finds to `onEvent` and flushes; `onFrame` stays unrun.
    if (script) script.settle();
    else { player.tick(0); flush(); }
  };
  const render = (force = false) => {
    if (!disposed && !replaying && (force || player.needs_render?.() !== false)) {
      player.render();
      media.frameRendered?.();
    }
  };
  const advance = (dt) => {
    syncGlobals();
    ledger.record(["tick", dt]);
    let advanced = dt;
    if (script) {
      const step = 1 / player.fps();
      accumulated += dt;
      advanced = 0;
      // ScriptHost invokes onFrame, then advances the Player exactly once.
      while (accumulated + 1e-10 >= step) {
        script.tick(step);
        accumulated -= step;
        advanced += step;
      }
    } else player.tick(dt);
    return advanced;
  };
  const pumpFrame = createFramePump({
    runtime: {
      player: () => player,
      script: () => script,
      media: () => media,
      state: () => ({ paused, replaying, disposed }),
      advance,
      afterDrain: (frame) => { rememberGlobals(); if (replaying) onReplayFrame?.({ frame: replayFrame, isTick: replayStepIsTick, payload: frame, player: publicPlayer }); },
    },
    host: {
      openUrl(request) {
        browser.open(request.url, request.target || "_blank", "noopener,noreferrer");
      },
      queueImageFetch,
      report,
      onEvent,
      onMachineReport,
      onComponentLifecycle,
      onComponentOutput,
    },
    view: {
      render,
      syncTextInput: () => bound.text?.sync(),
      syncAccessibility: () => bound.accessibility?.sync(),
    },
    clock: () => browser.performance,
    onFrame: (timing, payload) => onFrame?.(session, timing, payload),
  });
  const sync = (dt = 0) =>
    pumpFrame({ dtSec: dt, update: () => undefined, present: false, notify: false });
  // Time is suspended while paused, input is not, and the Gamepad API reports
  // nothing between polls. So a paused session keeps reading a controller while
  // one is connected and its canvas is displayed: every session reads the same
  // controller, and a scene another one covers must leave it to the scene on
  // top. A session that pauses on blur also needs the page's focus, because
  // without it the controller may be driving another window.
  const pollsPaused = () => Boolean(bound.gamepad?.connected()) && canvasDisplayed(canvas) &&
    (!bound.pausesOnBlur || canvas.ownerDocument?.hasFocus?.() !== false);
  const pump = makePump(browser, {
    clock: frameClock,
    current: () => !disposed && !disposing && !failed && !replaying,
    shouldSchedule: () => !paused || pollsPaused(),
    input() {
      const playing = !paused;
      // A disconnected controller gets a final poll to release held buttons.
      if (playing || pollsPaused() || !bound.gamepad?.connected()) bound.gamepad?.poll();
      return playing;
    },
    pump: pumpFrame,
    fail,
  });
  const schedule = () => pump.schedule();
  // `settles` answers, after `fn` ran, whether the scene took something a tick
  // has to resolve. Session calls are writes and input, so they do by default;
  // the callers that only present, read or reposition say so.
  const presentOnly = () => false;
  const action = (fn, settles = () => true) => {
    if (disposed || disposing) throw new Error("LAX session is disposed");
    if (failed) throw new Error("LAX session has failed");
    try {
      const { value } = pumpFrame({
        update: () => {
          syncGlobals();
          const result = fn();
          flush();
          // Asked every time, playing or not, so a caller's answer never goes stale.
          const took = settles();
          if (took && paused && !replaying && !disposed) settle();
          return result;
        },
        notify: false,
      });
      // No event says a hidden canvas is shown again; the host's next call does.
      schedule();
      return value;
    } catch (error) { fail(error); throw error; }
  };
  const nativeEffect = (command, method) => {
    if (disposed || disposing || failed) throw new Error("LAX session is unavailable");
    validateCommand(command, maxFrameSec);
    if (typeof player[method] !== "function") throw new Error("Native world effects require an updated Player WASM build");
    syncGlobals();
    const reserved = ledger.reserve(command);
    let result;
    try {
      let args = command.slice(1);
      if (command[0] === "world3dModel") args = [command[1], new TextEncoder().encode(command[2])];
      if (command[0] === "volumeStageAsset") {
        const digest = Uint8Array.from(command[4].match(/../g) ?? [], byte => parseInt(byte, 16));
        args = [command[1], command[2], command[3], digest];
      }
      result = player[method](...args);
      const writes = ["terrainUpdate", "particle3dEmit", "particle3dControl", "volumeUpdate"].includes(command[0]);
      let valid;
      if (command[0] === "volumeStageAsset") {
        let receipt = null;
        if (typeof result === "string" && result.length <= 512) {
          try { receipt = JSON.parse(result); } catch { receipt = null; }
        }
        valid = receipt && !Array.isArray(receipt) && Object.keys(receipt).length === 2 &&
          Object.hasOwn(receipt, "status") && Object.hasOwn(receipt, "digest") &&
          Number.isInteger(receipt.status) && receipt.status >= 0 && receipt.status <= 8 &&
          (receipt.status === 0
            ? Array.isArray(receipt.digest) && receipt.digest.length === 32 &&
              receipt.digest.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255)
            : receipt.digest === null);
        result = receipt;
      } else {
        valid = typeof result === "number" && Number.isFinite(result) &&
          (!writes || Number.isInteger(result) && result >= 0 && result <= 8) &&
          (command[0] !== "world3dModel" || Number.isInteger(result) && result >= 0 && result <= 0xffffffff);
      }
      if (!valid) {
        const error = new Error("Native world effect returned an invalid response");
        ledger.invalidate(error.message, INVALIDATION_CODES.NATIVE_EFFECT_INVALID_RESPONSE);
        fail(error);
        throw error;
      }
      reserved.commit();
    } finally { reserved.cancel(); }
    rememberGlobals();
    // Present the effect, but do not settle: half of these operations are reads,
    // and a read must not run a tick, not even a zero-time one.
    action(() => {}, presentOnly);
    return result;
  };
  // Declared state-machine inputs are written by the name the scene authored
  // (ADR-005 clause 3). A name no machine declares, or a value of another kind,
  // is refused: nothing changed, so nothing is journaled and nothing is redrawn.
  const declaredInput = (command, method) => {
    if (disposed || disposing || failed) throw new Error("LAX session is unavailable");
    validateCommand(command, maxFrameSec);
    if (typeof player[method] !== "function") throw new Error("Declared inputs require an updated player WASM build");
    syncGlobals();
    if (!player[method](...command.slice(1))) return false;
    ledger.record(command);
    rememberGlobals();
    action(() => {});
    return true;
  };
  // Made before the load, whose first step already hands it to `onReplayFrame`.
  // Direct native operations the allowlist names remain usable, and revoke
  // replay unless they are read-only queries; any other name throws.
  // Expose a facade, never a raw wasm pointer or an unbound native method.
  // The Player exports the read-only half of its surface (CQ73), so no getter
  // list is hand-typed here. A custom driver without the export still works:
  // an allowlisted call then revokes replay and any other getter throws.
  const readers = new Set(typeof readOnlyQueries === "function" ? readOnlyQueries() : []);
  const publicPlayer = new Proxy(Object.create(null), {
    get(_, name) {
      if (disposed || disposing) throw new Error("LAX session is disposed");
      if (typeof name !== "string" || (!PUBLIC_PLAYER_METHOD_SET.has(name) && !readers.has(name)) || typeof player[name] !== "function") {
        ledger.invalidate(`Direct native property access (${String(name)}) is not replayable`, INVALIDATION_CODES.DIRECT_NATIVE_ACCESS);
        throw new Error("Use supported session APIs, not raw native properties");
      }
      return (...args) => {
        if (disposed || disposing) throw new Error("LAX session is disposed");
        if (!readers.has(name)) ledger.invalidate(`Direct native operation ${String(name)} is not replayable`, INVALIDATION_CODES.DIRECT_NATIVE_OPERATION);
        return player[name](...args);
      };
    },
    has(_, name) { return !disposed && !disposing && typeof name === "string" && (PUBLIC_PLAYER_METHOD_SET.has(name) || readers.has(name)) && typeof player[name] === "function"; }, set() { ledger.invalidate("Direct native property writes are not replayable", INVALIDATION_CODES.DIRECT_NATIVE_WRITE); throw new Error("Native player properties are read-only"); },
  });
  try {
    if (scope) player.set_global_scope(scope);
    player.set_unsupported_features?.(browserFeatureGaps(browser, scriptOptions.workerFactory));
    if (hostProfile !== undefined) {
      if (typeof player.set_host_profile !== "function") throw new Error("LittleA: this Player does not support host compatibility profiles.");
      player.set_host_profile(JSON.stringify(hostProfile));
    }
    const bounds = player.hostBounds?.();
    if (!prepared && bounds && bytes.byteLength > bounds.maxBundleBytes)
      throw new Error(`LittleA: LAB exceeds ${bounds.maxBundleBytes} bytes`);
    if (prepared) {
      if (typeof player.load_prepared !== "function") {
        throw new Error("LittleA: this Player does not support prepared files.");
      }
      player.load_prepared(prepared);
      releasePrepared();
    } else player.load_lab(bytes);
    loaded = true;
    tracksGlobals = player.has_global_models?.() === true;
    const seed = saved?.commands[0]?.[0] === "globalSeed" ? saved.commands[0][1] : null;
    if (saved && tracksGlobals && seed === null) throw new Error("Global scenes require a native replay seed");
    if (seed !== null) {
      if (!tracksGlobals) throw new Error("Global replay requires an updated native global-scope scene");
      player.restore_global_data(seed);
    }
    if (tracksGlobals) {
      if (seed !== null) ledger.record(["globalSeed", seed]);
      else recordGlobals("globalSeed");
    }
    rememberGlobals();
    if (openUrls.length) player.set_open_url_policy(openUrls, true);
    else player.deny_open_url();
    // Packed into the bundle or on a server: either way the frames come from the browser's decoder.
    if (player.video_assets().length || (player.networkVideos?.() ?? []).length) ledger.invalidate("Native snapshots do not support decoded video state", INVALIDATION_CODES.VIDEO_ASSETS);
    // A live stream's state comes from the network, outside the journal, so a
    // replay could not reproduce what its listeners did.
    if ((player.liveStreams?.() ?? []).length) ledger.invalidate("Snapshots do not support a live stream's state", INVALIDATION_CODES.LIVE_STREAM);
    // Nor what became of a broadcast; and a replay of its start would put a camera on air.
    if ((player.broadcasts?.() ?? []).length) ledger.invalidate("Snapshots do not support a broadcast's state", INVALIDATION_CODES.LIVE_STREAM);
    // A camera the scene shows or records from (ADR-103): its joints and pixels come from the lens.
    if ((player.liveCameras?.() ?? []).length) ledger.invalidate("Snapshots do not support what a camera shows", INVALIDATION_CODES.LOCAL_CAMERA);
    // The same holds for the other players in a lobby room.
    if (peers && (player.peerSlots?.() ?? []).length) ledger.invalidate("Snapshots do not support a peer's camera", INVALIDATION_CODES.PEER_CAMERA);
    const mediaCanvas = {
      ownerDocument: canvas.ownerDocument,
      addEventListener(name, listener) {
        canvas.addEventListener(name, listener);
        if (name === "pointerdown") unlockAudio = listener;
      },
      removeEventListener(name, listener) { canvas.removeEventListener(name, listener); },
      // A `<mx:Broadcast source="scene">` publishes what this canvas shows.
      captureStream: canvas.captureStream ? (frameRate) => canvas.captureStream(frameRate) : undefined,
    };
    media = skipMedia ? NO_MEDIA : createMediaHost(player, mediaCanvas, { paused: true, onError: report, live, peers, networkGrant, onFrame: () => {
      if (!disposed && !replaying) { try { render(true); } catch (error) { fail(error); } }
    } });
    await media.load();
    const wasm = player.script_wasm();
    if (wasm?.length) scriptQueries = readOnlyScriptExports(wasm);
    const compiledScript = wasm?.length ? ScriptHost.compile(wasm) : null;
    if (compiledScript && WebAssembly.Module.imports(compiledScript)
      .some(entry => entry.module === "la" && entry.name === "workerSpawn")) {
      if (saved) throw new Error("Worker-backed sessions cannot be restored from snapshots");
      ledger.invalidate("Snapshots do not support asynchronous worker state", INVALIDATION_CODES.SCRIPT_WORKER);
    }
    if (compiledScript && WebAssembly.Module.imports(compiledScript)
      .some(entry => entry.module === "la" && entry.name === "netFetch")) {
      if (saved) throw new Error("Fetch-backed sessions cannot be restored from snapshots");
      ledger.invalidate("Snapshots do not support asynchronous fetch answers", INVALIDATION_CODES.SCRIPT_NET_FETCH);
    }
    if (compiledScript && WebAssembly.Module.imports(compiledScript)
      .some(entry => entry.module === "la" && entry.name === "hostCall")) {
      if (saved) throw new Error("Host-bridge sessions cannot be restored from snapshots");
      ledger.invalidate("Snapshots do not support asynchronous host answers", INVALIDATION_CODES.SCRIPT_HOST_CALL);
    }
    // How many generated frames fit, and how many are still queued, depend on
    // the audio clock, so a replay would not answer the script the same way.
    if (compiledScript && WebAssembly.Module.imports(compiledScript)
      .some(entry => entry.module === "la" && ["audioRate", "pushAudio", "queuedAudio"].includes(entry.name))) {
      if (saved) throw new Error("Generated-audio sessions cannot be restored from snapshots");
      ledger.invalidate("Snapshots do not support generated audio", INVALIDATION_CODES.GENERATED_AUDIO);
    }
    if (compiledScript && !skipScript) script = new ScriptHost(player, compiledScript, {
      clock: browser.performance ?? null,
      workerModules: scriptOptions.workerModules,
      workerFactory: scriptOptions.workerFactory,
      storage: scriptStorage,
      networkGrant,
      hostGrant,
      held, pointer, budgets: { ...GAME_SCRIPT_BUDGETS, ...scriptOptions.budgets },
      onWarning: (error) => { throw error; },
      onSoundRequests: (requests) => { if (!replaying) media.soundRequests(requests); },
      audioSink: media.generatedAudio?.() ?? null,
      // Somebody pressed play in the scene. A replay has the `play` that followed in its journal.
      onPlayRequest: () => {
        if (replaying || frameDriven) return;
        browser.queueMicrotask(() => { if (paused && !disposed && !disposing && !failed) session.play(); });
      },
    });
    player.pause();
    if (frameDriven) {
      player.set_seed(BigInt.asUintN(64, BigInt(frameDriven.seed)));
      ledger.invalidate("A networked game's record is its room's frame log", INVALIDATION_CODES.LIVE_MULTIPLAYER);
    }
    pump.turn(sync);
  } catch (error) {
    releasePrepared();
    const failure = error instanceof Error ? error : new Error(String(error));
    failed = true;
    dispose();
    report(failure);
    throw failure;
  }
  session = {
    player: publicPlayer,
    // How a frame-driven scene moves, and the only way it does; null for any other session.
    frames: frameDriven ? Object.freeze({
      seed: frameDriven.seed,
      fps: player.fps(),
      /** The scene's declared inputs, `[{ name, kind }]` sorted by name. */
      inputs: Object.freeze([...player.state_inputs()].map((input) => Object.freeze({ ...input }))),
      /**
       * Run one frame of `1 / fps` with these inputs, `[name, kind, value]` in order.
       * A value the scene already holds is not written again, and one it dropped is:
       * entering a nested state resets the inputs inside it.
       */
      step(writes, { present = true } = {}) {
        if (disposed || disposing || failed) throw new Error("LAX session is unavailable");
        if (paused) session.play();
        try {
          for (const [name, kind, value] of writes) {
            if (kind === "trigger") player.fire_trigger(name);
            else if (kind === "bool") { if (player.bool_input(name) !== value) player.set_bool(name, value); }
            else if (kind === "number") { if (player.number_input(name) !== Math.fround(value)) player.set_number(name, value); }
            else if (player.string_input(name) !== value) player.set_string(name, value);
          }
          pumpFrame({ dtSec: 1 / player.fps(), present, notify: present });
        } catch (error) { fail(error); throw error; }
      },
    }) : null,
    refreshDataBindings: () => action(() => {}),
    revision,
    get snapshotUnavailable() { return disposed || disposing ? "LAX session is disposed" : failed ? "LAX session has failed" : ledger.reason; }, get snapshotInvalidation() { return ledger.invalidation ?? (disposed || disposing ? Object.freeze({ code: "session_disposed", reason: "LAX session is disposed", frame: ledger.tickCount }) : failed ? Object.freeze({ code: "session_failed", reason: "LAX session has failed", frame: ledger.tickCount }) : null); },
    snapshot() {
      if (session.snapshotUnavailable) throw new Error(session.snapshotUnavailable);
      syncGlobals();
      return ledger.snapshot();
    },
    invalidateSnapshot(reason, code = INVALIDATION_CODES.HOST_INVALIDATED) {
      if (disposed || disposing || failed) throw new Error("LAX session is unavailable");
      if (typeof reason !== "string" || !reason.trim() || new TextEncoder().encode(reason).length > SNAPSHOT_LIMITS.reasonBytes) {
        throw new TypeError(`Snapshot invalidation requires a reason of 1-${SNAPSHOT_LIMITS.reasonBytes} UTF-8 bytes`);
      }
      if (code !== undefined && !isValidInvalidationCode(code)) throw new TypeError(`Unknown snapshot invalidation code: ${String(code)}`); ledger.invalidate(reason, code);
    },
    readData(path = "") {
      if (disposed || disposing || failed) throw new Error("LAX session is unavailable");
      if (typeof path !== "string" || path.length > 4096) throw new TypeError("Expected a bounded data path");
      if (typeof player.data_json !== "function") throw new Error("Native variable JSON requires an updated player WASM build");
      return JSON.parse(player.data_json(path));
    },
    readComponentOutput(instance, output) {
      if (disposed || disposing || failed) throw new Error("LAX session is unavailable");
      validateComponentNames(instance, output);
      if (typeof player.component_output_json !== "function") throw new Error("Native component contracts require an updated player WASM build");
      return JSON.parse(player.component_output_json(instance, output));
    },
    componentViewState(instance) {
      if (disposed || disposing || failed) throw new Error("LAX session is unavailable");
      validateComponentNames(instance, "", true);
      if (typeof player.component_view_state !== "function") throw new Error("Native component states require an updated player WASM build");
      return player.component_view_state(instance);
    },
    systemInfo() {
      if (disposed || disposing || failed) throw new Error("LAX session is unavailable");
      const navigator = browser.navigator, screen = browser.screen;
      const [width, height] = player.stage_size();
      return {
        runtime: "browser", platform: navigator.platform, language: navigator.language,
        languages: [...navigator.languages], online: navigator.onLine, secureContext: browser.isSecureContext,
        viewport: { width: browser.innerWidth, height: browser.innerHeight, pixelRatio: browser.devicePixelRatio },
        screen: { width: screen.width, height: screen.height,
          orientation: screen.orientation?.type ?? null, angle: screen.orientation?.angle ?? null },
        touchPoints: navigator.maxTouchPoints, stage: { width, height },
        fullscreen: canvas.ownerDocument.fullscreenElement === canvas,
      };
    },
    resize(width, height) {
      const command = ["resize", width, height];
      validateCommand(command, maxFrameSec);
      return action(() => {
        resizeCanvas(canvas, player, width, height, script);
        ledger.record(command);
      });
    },
    setSpeed(value) {
      const command = ["setSpeed", value];
      validateCommand(command, maxFrameSec);
      return action(() => { player.set_speed(value); ledger.record(command); });
    },
    // Scrub the scene's own timeline to `frame` without changing the play
    // state, as the C ABI and the Swift view seek (ADR-005 clause 2). Node
    // timelines a time remap locks to the scene follow it; any other clip, a
    // body or a state machine has no frame to jump to and stays where it is. A
    // paused seek settles like any other write, and a scripted scene's
    // fixed-step remainder starts again from the new frame.
    seek(frame) {
      const command = ["seek", frame];
      validateCommand(command, maxFrameSec);
      return action(() => { player.set_frame(frame); accumulated = 0; ledger.record(command); });
    },
    setViewState(name) {
      if (disposed || disposing || failed) throw new Error("LAX session is unavailable");
      const command = ["setViewState", name];
      validateCommand(command, maxFrameSec);
      if (typeof player.set_view_state !== "function") throw new Error("Native view states require an updated player WASM build");
      syncGlobals();
      player.set_view_state(name);
      ledger.record(command);
      rememberGlobals();
      return action(() => {});
    },
    // Put the scene's design tokens in a mode its theme names, such as "dark", or
    // back in the theme's own values with "". The scene goes on from where it is.
    setTokenMode(mode) {
      if (disposed || disposing || failed) throw new Error("LAX session is unavailable");
      const command = ["setTokenMode", mode];
      validateCommand(command, maxFrameSec);
      if (typeof player.set_token_mode !== "function") throw new Error("Design-token modes require an updated player WASM build");
      syncGlobals();
      player.set_token_mode(mode);
      ledger.record(command);
      rememberGlobals();
      return action(() => {});
    },
    setComponentViewState(instance, name) {
      if (disposed || disposing || failed) throw new Error("LAX session is unavailable");
      const command = ["setComponentViewState", instance, name];
      validateCommand(command, maxFrameSec);
      if (typeof player.set_component_view_state !== "function") throw new Error("Native component states require an updated player WASM build");
      syncGlobals();
      player.set_component_view_state(instance, name);
      ledger.record(command);
      rememberGlobals();
      return action(() => {});
    },
    writeComponentInput(instance, input, value) {
      if (disposed || disposing || failed) throw new Error("LAX session is unavailable");
      const command = componentInputCommand(instance, input, value);
      if (typeof player.set_component_input_json !== "function") throw new Error("Native component contracts require an updated player WASM build");
      syncGlobals();
      player.set_component_input_json(instance, input, JSON.stringify(command[3]));
      ledger.record(command);
      rememberGlobals();
      return action(() => {});
    },
    writeData(path, value) {
      if (disposed || disposing || failed) throw new Error("LAX session is unavailable");
      const command = dataCommand(path, value);
      if (typeof player.set_data_json !== "function") throw new Error("Native variable JSON requires an updated player WASM build");
      // Native validation is atomic. A rejected patch is not a failed session,
      // and must not enter the ledger; bindings update on the next native tick.
      syncGlobals();
      player.set_data_json(path, JSON.stringify(command[2]));
      ledger.record(command);
      rememberGlobals();
      return action(() => {});
    },
    // One batch of placements, swaps and removals, applied natively as one
    // revision or not at all. A refused batch changed nothing, so it throws
    // without failing the session and never enters the ledger.
    compose(operations) {
      if (disposed || disposing || failed) throw new Error("LAX session is unavailable");
      const command = composeCommand(operations);
      if (typeof player.compose !== "function") throw new Error("Native composition requires an updated player WASM build");
      syncGlobals();
      player.compose(JSON.stringify(command[1]));
      ledger.record(command);
      rememberGlobals();
      return action(() => {});
    },
    setInput(name, value) {
      const write = typeof value === "boolean" ? "set_bool" : typeof value === "number" ? "set_number" : "set_string";
      return declaredInput(["setInput", name, value], write);
    },
    fireTrigger(name) {
      return declaredInput(["fireTrigger", name], "fire_trigger");
    },
    world3dModel(world, name) {
      return nativeEffect(["world3dModel", world, name], "world3d_model");
    },
    terrainUpdate(world, model, json) {
      return nativeEffect(["terrainUpdate", world, model, json], "terrain_update_json");
    },
    terrainRead(world, model, index, field) {
      return nativeEffect(["terrainRead", world, model, index, field], "terrain_read");
    },
    particle3dEmit(world, model, count) {
      return nativeEffect(["particle3dEmit", world, model, count], "particle3d_emit");
    },
    particle3dControl(world, model, operation) {
      return nativeEffect(["particle3dControl", world, model, operation], "particle3d_control");
    },
    particle3dRead(world, model, field) {
      return nativeEffect(["particle3dRead", world, model, field], "particle3d_read");
    },
    particle3dSample(world, model, index, field) {
      return nativeEffect(["particle3dSample", world, model, index, field], "particle3d_sample");
    },
    volumeUpdate(world, model, revision, json) {
      return nativeEffect(["volumeUpdate", world, model, revision, json], "volume_update_json");
    },
    volumeRead(world, model, field) {
      return nativeEffect(["volumeRead", world, model, field], "volume_read");
    },
    volumeStageAsset(world, model, json, expectedDigest = "") {
      return nativeEffect(["volumeStageAsset", world, model, json, expectedDigest], "volume_stage_asset_json");
    },
    get paused() { return paused; },
    // Whether the canvas is laid out. A scene stack hides the canvas of a scene
    // it covers, and input no DOM event routes to a canvas asks this first.
    get displayed() { return canvasDisplayed(canvas); },
    get failed() { return failed; },
    get disposed() { return disposed || disposing; },
    // Apply, then journal, behind the same guard as every other mutator: a mute
    // the media host refused moved nothing, so it must not reach the replay log.
    setMuted(value) {
      if (disposed || disposing || failed) throw new Error("LAX session is unavailable");
      const command = ["setMuted", Boolean(value)];
      media.setMuted(command[1]);
      ledger.record(command);
    },
    // How many bytes of linear memory the Player's and the script's WebAssembly
    // hold, each null where this host cannot say: a Player from a custom loader
    // keeps its memory to itself, and a scene without a script has none.
    memoryUse() {
      return {
        player: loadPlayer === defaultLoadPlayer ? playerMemory?.buffer.byteLength ?? null : null,
        script: script?.instance?.exports?.memory?.buffer?.byteLength ?? null,
      };
    },
    /** A host with its own pump can still keep the session-owned mirror current. */
    syncAccessibility() {
      if (disposed || disposing || failed) return false;
      bound.accessibility?.sync();
      return Boolean(bound.accessibility);
    },
    // One accepted tick while paused (ADR-021: a step is one delivered input or
    // one accepted tick). The clock runs for exactly one frame of the scene's own
    // rate and stops again, journaled as what it is — play, that tick, pause — so
    // a replay steps where the live session did. A playing session has no step to
    // take, and is left alone.
    // A frame that throws fails the session, as it would in the frame loop, and
    // the clock stops again either way: a step never leaves a session running.
    step() {
      if (disposed || disposing || failed) throw new Error("LAX session is unavailable");
      if (!paused) return false;
      session.play();
      try {
        const dtSec = 1 / player.fps();
        pumpFrame({ dtSec });
      }
      catch (error) { fail(error); throw error; }
      finally { pause(); }
      return true;
    },
    play() {
      if (disposed || disposing || failed) throw new Error("LAX session is unavailable");
      if (!paused) {
        // A host keyboard gesture may arrive after autoplay started silently.
        if (!replaying) unlockAudio();
        return;
      }
      syncGlobals();
      ledger.record(["play"]);
      paused = false;
      frameClock.reset();
      player.play();
      rememberGlobals();
      // A host play button can provide the gesture, not only the canvas.
      if (!replaying) {
        unlockAudio();
        media.sync(false);
        schedule();
      }
    },
    pause: () => { if (!disposing) pause(); }, dispose,
    semanticAction(handle, operation, value = 0) {
      const command = ["semanticAction", handle, operation, value];
      validateCommand(command, maxFrameSec);
      // Apply before journaling, the way a declared input does. The engine refuses a
      // gesture with nowhere to go — the page past the last one, an Escape with no
      // dialog above it — and a log carrying a command that moved nothing is a replay
      // of something no reader can see. The refusal still reaches the caller, on
      // `code: "refused"`, because a mirror that claims a scroll that did not happen
      // is worse than one that claims none. It must not reach `action`'s catch, which
      // fails the session over anything it is handed: a reader who scrolls to the end
      // of the content has reached it, not broken it.
      let refusal = null, result;
      action(() => {
        try { result = player.semantic_action(handle, operation, value); }
        catch (error) {
          if (error?.code !== "refused") throw error;
          refusal = error;
          return;
        }
        ledger.record(command);
      });
      if (refusal) throw refusal;
      return result;
    },
    cancelDelayedActions() {
      return action(() => {
        ledger.record(["cancelDelayedActions"]);
        return player.cancel_delayed_actions();
      });
    },
    call(name, ...args) {
      validateCommand(["call", name, ...args], maxFrameSec);
      if (scriptQueries.has(name)) {
        if (disposed || disposing || failed) throw new Error("LAX session is unavailable");
        try { syncGlobals(); const result = script.call(name, ...args); rememberGlobals(); return result; }
        catch (error) { fail(error); throw error; }
      }
      return action(() => {
        if (!script) throw new Error("This LAB has no LittleScript module");
        ledger.record(["call", name, ...args]);
        return script.call(name, ...args);
      });
    },
    // The core namespace represents one primary controller, not multiple pads.
    setGamepadButton(index, pressed) {
      const command = ["setGamepadButton", index, pressed];
      validateCommand(command, maxFrameSec);
      return action(() => {
        ledger.record(command);
        return gamepadButton(index, pressed);
      });
    },
    setGamepadAxis(index, value) {
      const command = ["setGamepadAxis", index, value];
      validateCommand(command, maxFrameSec);
      return action(() => {
        ledger.record(command);
        return gamepadAxis(index, value);
      });
    },
    // Independent script contacts; setPointer remains the sole native pointer.
    setTouch(id, x, y, pressed) {
      const command = ["setTouch", id, x, y, pressed];
      validateCommand(command, maxFrameSec);
      if (pressed && !touches.has(id) && touches.size >= SNAPSHOT_LIMITS.touches) {
        throw new RangeError(`Native sessions support at most ${SNAPSHOT_LIMITS.touches} simultaneous touch contacts`);
      }
      return action(() => {
        ledger.record(command);
        return touch(id, x, y, pressed);
      });
    },
    setKey(code, down) {
      const numeric = keyCode(code);
      // A slot the shared table does not name — `0` above all, the slot every
      // unmapped key used to share — is refused rather than held.
      if (!Number.isInteger(numeric) || numeric < 0 || numeric > 255 || scriptKeyName(numeric) === undefined) {
        throw new TypeError("Expected a keyCode the key table names, or a KeyboardEvent.code");
      }
      return action(() => {
        ledger.record(["setKey", numeric, Boolean(down)]);
        if (down) {
          if (!held.has(numeric)) player.key_down(scriptKeyName(numeric));
          held.add(numeric);
        } else {
          held.delete(numeric);
          player.key_up(scriptKeyName(numeric));
        }
      });
    },
    setPointer(x, y, down) {
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new TypeError("Expected finite scene coordinates");
      // A hover the scene did not take changed nothing, so it has nothing to settle.
      let taken = true;
      return action(() => {
        ledger.record(["setPointer", x, y, Boolean(down)]);
        const wasDown = pointer.down;
        const [width, height] = canvasLogicalSize(canvas, player);
        Object.assign(pointer, { x, y, down: Boolean(down), inside: x >= 0 && y >= 0 && x < width && y < height });
        if (down && !wasDown) player.pointer_down(x, y);
        else if (!down && wasDown) {
          if (typeof player.pointer_drag === "function") player.pointer_drag(x, y);
          player.pointer_up();
        }
        else if (down) player.pointer_drag(x, y);
        else taken = player.pointer_move(x, y) !== false;
      }, () => taken);
    },
    // The platform abandoned the press: the scene sees a cancel, never a release.
    cancelPointer() {
      return action(() => {
        ledger.record(["cancelPointer"]);
        cancelPress();
      });
    },
  };
  if (saved) {
    try {
      if (ledger.reason) throw new Error(ledger.reason);
      const started = performance.now();
      let yielded = started;
      replayFrame = 0;
      for (let i = 0; i < saved.commands.length; i++) {
        const [name, ...args] = saved.commands[i];
        if (name === "globalSeed" || name === "storage") continue;
        if (name === "globalState") {
          player.restore_global_data(args[0]);
          ledger.record(["globalState", args[0]]);
          rememberGlobals();
        }
        else if (name === "tick") {
          replayStepIsTick = true;
          try { pumpFrame({ dtSec: args[0], notify: false, present: false }); }
          finally { replayStepIsTick = false; }
          if (replayPace) {
            player.render();
            await replayPace({ frame: replayFrame, dtSec: args[0] });
            yielded = performance.now();
          }
          replayFrame++;
        }
        else if (name === "settle") { settle(); sync(); }
        else session[name](...args);
        // `replayMs` bounds a restore that somebody waits for. A paced one is watched, and lasts
        // as long as its recording.
        if (!replayPace && performance.now() - started > SNAPSHOT_LIMITS.replayMs) throw new Error("Native snapshot replay exceeded 30 seconds");
        if (i % 32 === 31 || performance.now() - yielded >= 8) {
          await new Promise((resolve) => browser.setTimeout(resolve, 0));
          yielded = performance.now();
        }
      }

      scriptStorage.goLive();
      replaying = false;
      // Historical sounds/events are discarded; the restored live clock starts
      // with zero elapsed wall time, retaining its fixed-step remainder.
      frameClock.reset();
      schedule();
    } catch (error) {
      failed = true;
      dispose();
      throw error instanceof Error ? error : new Error(String(error));
    }
  }
  // S23-28: every step from here to the last binding can throw (an attach
  // failing, a bad grant). Each goes through this catch, so a failed create
  // never leaves a live Player with handlers firing against a session nobody
  // owns. `fail` and `dispose` are both idempotent.
  const orDispose = (step) => (...args) => {
    try { return step(...args); }
    catch (error) {
      fail(error);
      dispose();
      throw error;
    }
  };
  orDispose(() => {
    session.storage = storageGrant === null ? null : bindDataStorage(session, storageGrant, undefined, storageStore);
    session.network = networkHost = networkGrant === null ? null : bindNetwork(session, networkGrant);
    pointerLockHost = createPointerLock(canvas, session, { granted: pointerLock, pointer, onError: fail });
    session.pointerLock = Object.freeze({
      get granted() { return pointerLockHost.granted; },
      get supported() { return pointerLockHost.supported; },
      get locked() { return pointerLockHost.locked; },
      request: () => pointerLockHost.request(),
      release: () => pointerLockHost.release(),
    });
  })();
  const bindings = createSessionBindings(canvas, browser, bound, {
    session, player, ledger, on, action, schedule, pause, fail, report, usable: () => !disposed && !failed,
    held, pointer, touches, gamepadButtons, gamepadAxes,
    hears: (name) => typeof script?.instance.exports[name] === "function",
  });
  return {
    session,
    attach: Object.freeze(Object.fromEntries(Object.entries(bindings).map(([name, bind]) => [name, orDispose(bind)]))),
    /** Draw the first frame and let the pump run, once what resizes the canvas is attached. */
    start: orDispose(() => {
      pump.turn(() => pumpFrame({
        update: () => undefined,
        drain: false,
        forceRender: true,
        notify: false,
        afterDrain: false,
      }));
      schedule();
    }),
  };
}

/**
 * Own one paused LAB playback instance. Input coordinates are scene pixels.
 * scriptOptions.workerModules registers named Uint8Array worker modules in
 * addition to bundled workers. Worker-backed sessions cannot be snapshotted.
 * A custom `loadPlayer` that wraps the Player constructor should also pass the
 * module's `readOnlyQueries` export, which tells a pure getter from a mutation:
 * without it every allowlisted call revokes replay and any other getter throws.
 * A `snapshot` is restored as fast as it goes and draws nothing until it is done.
 * `replayPace` shows it instead: each tick is drawn, and `replayPace({ frame, dtSec })`
 * is awaited after it, so a host waits as long as the tick lasted. Throwing ends it.
 */
export async function createLaxSession(canvas, bytes, {
  bindInput = true,
  bindGamepad = bindInput,
  bindTouch = bindInput,
  bindAccessibility = bindInput,
  bindTextInput = bindInput,
  pauseOnBlur = true,
  autoResize = true,
  externalPump = false,
  ...options
} = {}) {
  for (const [name, value] of Object.entries({ pauseOnBlur, autoResize, externalPump })) {
    if (typeof value !== "boolean") throw new TypeError(`Expected a boolean ${name} option`);
  }
  // Every peer of a networked game must run the same frames, so nothing local
  // reaches a frame-driven scene: no input binding, no resize, no pause of a hidden
  // or blurred page, each of which would settle one peer's scene once more than
  // the others'.
  const driven = options.frameDriven !== undefined;
  const { session, attach, start } = await openLaxSession(canvas, bytes, {
    ...options, pump: driven || externalPump ? hostPump : sessionPump,
  });
  if (!driven) {
    attach.page({ pauseOnBlur });
    if (bindTextInput) attach.textInput();
    if (bindAccessibility) attach.accessibility();
    if (bindGamepad) attach.gamepad();
    if (bindTouch) attach.touch();
    if (autoResize) attach.canvasResize();
  }
  start();
  if (!driven && bindInput) {
    attach.pointerAndKeys();
    attach.wheel();
    attach.reducedMotion();
  }
  return session;
}

/**
 * Explicit allowlist of Web Player methods reachable through `session.player`
 * (ARCH74). Internal wasm-bindgen glue (`__wbg_ptr`, `constructor`), lifecycle
 * methods (`free`, `load_lab`, `set_unsupported_features`, `deny_open_url`),
 * and session-owned queue drains are excluded so the Proxy narrows the surface
 * instead of exposing the entire native object.
 */
export const PUBLIC_PLAYER_METHODS = Object.freeze([
  // Playback, stage & rendering queries/controls
  "atlas_preview_frame",
  "atlas_read",
  "audio_clips",
  "backend",
  "cancel_tween",
  "delayed_action_error",
  "grid_work",
  "is_playing",
  "machine_states",
  "needs_host_sync",
  "needs_render",
  "node_boxes",
  "pause",
  "pending_delayed_actions",
  "pixelRatio",
  "play",
  "playhead",
  "read_pixel",
  "render",
  "responsive",
  "sceneViewport",
  "script_wasm",
  "setPixelRatio",
  "set_frame",
  "set_scroll_progress",
  "speed",
  "sprite_metadata_json",
  "stage_size",
  "stop",
  "text_bbcode_work",
  "text_stage_identity",
  "tick",
  "timer_value",
  "total_frames",
  "video_assets",
  "viewport_mode",
  "warnings",
  // Nodes, transforms, prefabs, objects, inventory, selection & widgets
  "flush_objects",
  "get_rotation",
  "get_scale_x",
  "get_scale_y",
  "get_text",
  "get_x",
  "get_y",
  "handle_of",
  "has_node",
  "inventory_add",
  "inventory_configure",
  "inventory_count",
  "inventory_craft",
  "inventory_slot_amount",
  "inventory_slot_item",
  "inventory_status",
  "inventory_transfer",
  "object_configure",
  "object_last_spawned",
  "object_request_destroy",
  "object_request_spawn",
  // The Play studio's live polygon redraw writes a Path while the handle drags;
  // PL03 predates this allowlist (ARCH74), so the write threw on every pointer
  // move and the preview kept its stale outline.
  "path_data_set_metered",
  "prefab_configure",
  "prefab_count",
  "select_group",
  "selection_at",
  "selection_count",
  "selection_status",
  "set_transform",
  "set_visible",
  "set_x",
  "set_y",
  "widget_index",
  "widget_selected",
  "widget_text",
  "widget_value",
  // Typed data, state-machine inputs, view states & components
  "bool_input",
  "component_instance",
  "component_output_json",
  "component_view_state",
  "compose",
  "data_boolean",
  "data_color",
  "data_enum",
  "data_image",
  "data_json",
  "data_number",
  "data_paths",
  "data_text",
  "data_trigger_generation",
  "has_component_instance",
  "number_input",
  "script_object_data_count",
  "script_object_data_read_json",
  "script_object_data_result_length",
  "script_object_data_revision",
  "script_object_data_set_number",
  "script_object_data_status",
  "script_property",
  "script_text_to_number",
  "string_input",
  "set_component_input_json",
  "set_component_view_state",
  "set_data_boolean",
  "set_data_color",
  "set_data_enum",
  "set_data_image",
  "set_data_number",
  "set_data_text",
  "set_token_mode",
  "set_view_state",
  "token_mode",
  "token_modes",
  "view_state",
  "view_states",
  // Text & semantics
  "focus_text",
  "replace_text",
  "semantic_action",
  "semantic_nodes",
  "semantic_revision",
  "semantic_set_text",
  "text_state",
  // Assets & media (ADR-005 clause 5)
  "fontCacheStats",
  "imageCacheStats",
  "lastFontError",
  "lastSupplyImageError",
  "loadFont",
  "supplyImage",
  "supplyVideoFrame",
  "unloadFont",
  "unresolvedFonts",
  "unresolvedImages",
  // World3D, terrain, particles & volumes
  "particle3d_emit",
  "particle3d_read",
  "particle3d_sample",
  "terrain_read",
  "terrain_update_json",
  "volume_capture_json",
  "volume_snapshot_json",
  "world3d_animation_command",
  "world3d_animation_read",
  "world3d_effects_status",
  "world3d_model",
  "world3d_read",
  "world3d_status",
  "world3d_update",
]);

const PUBLIC_PLAYER_METHOD_SET = new Set(PUBLIC_PLAYER_METHODS);
