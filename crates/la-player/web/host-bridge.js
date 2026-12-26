export const HOST_BRIDGE_LIMITS = Object.freeze({
  maxRequestBytes: 256 * 1024, maxResponseBytes: 1024 * 1024,
  maxConcurrent: 8, timeoutMs: 30_000,
});
export const HOST_STATUS = Object.freeze({
  success: 0, invalidRequest: 1, denied: 2, ioFailed: 3, invalidMemory: 4,
  invalidUtf8: 5, bufferTooSmall: 6, missing: 7, notConfigured: 8,
  busy: 9, pending: 10,
});
const NAME = /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/;
const own = (value) => value && typeof value === "object" &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
const bytesOf = (value) => {
  if (value instanceof Uint8Array) return value.slice();
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  throw new TypeError("Host callback must return Uint8Array, ArrayBuffer or void");
};

export function validateHostOptions(options) {
  if (!own(options) || Reflect.ownKeys(options).some((key) =>
    !["callbacks", ...Object.keys(HOST_BRIDGE_LIMITS)].includes(key))) {
    throw new TypeError("Invalid host bridge options");
  }
  if (!own(options.callbacks)) throw new TypeError("Host callbacks must be an object");
  const callbacks = {};
  for (const [name, handler] of Object.entries(options.callbacks)) {
    if (!NAME.test(name)) throw new TypeError(`Invalid host callback name: ${name}`);
    if (typeof handler !== "function") throw new TypeError(`Host callback ${name} must be a function`);
    callbacks[name] = handler;
  }
  const limits = {};
  for (const [key, maximum] of Object.entries(HOST_BRIDGE_LIMITS)) {
    const value = options[key] ?? (key === "timeoutMs" ? 10_000 : key === "maxConcurrent" ? 4 : maximum);
    if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
      throw new RangeError(`${key} must be between 1 and ${maximum}`);
    }
    limits[key] = value;
  }
  return Object.freeze({ callbacks: Object.freeze(callbacks), ...limits });
}

export function createHostBridge(options) {
  const grant = validateHostOptions(options);
  const slots = new Map();
  let nextId = 0, lastStatus = HOST_STATUS.success, disposed = false;
  const available = () => { if (disposed) throw new Error("Host bridge is disposed"); };
  const complete = (id, outcome) => {
    const slot = slots.get(id);
    if (!slot || slot.outcome || disposed) return;
    slot.controller = null;
    slot.performing = false;
    slot.outcome = outcome;
  };
  return Object.freeze({
    statuses: HOST_STATUS,
    submit(name, payload) {
      available();
      if (typeof name !== "string" || !NAME.test(name) || !(payload instanceof Uint8Array) ||
          payload.length > grant.maxRequestBytes) {
        lastStatus = HOST_STATUS.invalidRequest;
        return -1;
      }
      if (!Object.hasOwn(grant.callbacks, name)) {
        lastStatus = HOST_STATUS.denied;
        return -1;
      }
      if (slots.size >= HOST_BRIDGE_LIMITS.maxConcurrent || nextId >= 0xffffffff) {
        lastStatus = HOST_STATUS.busy;
        return -1;
      }
      const id = nextId++;
      slots.set(id, { name, payload: payload.slice(), outcome: null, performing: false, controller: null });
      lastStatus = HOST_STATUS.success;
      return id;
    },
    status(id) {
      const slot = slots.get(id >>> 0);
      return !slot ? HOST_STATUS.missing : !slot.outcome
        ? HOST_STATUS.pending : slot.outcome.ok ? HOST_STATUS.success : slot.outcome.status;
    },
    length(id) {
      const slot = slots.get(id >>> 0);
      if (!slot) { lastStatus = HOST_STATUS.missing; return -1; }
      if (!slot.outcome) { lastStatus = HOST_STATUS.pending; return -1; }
      if (!slot.outcome.ok) { lastStatus = slot.outcome.status; return -1; }
      lastStatus = HOST_STATUS.success;
      return slot.outcome.bytes.length;
    },
    read(id) {
      const slot = slots.get(id >>> 0);
      if (!slot) { lastStatus = HOST_STATUS.missing; throw new Error("Missing host call"); }
      if (!slot.outcome) { lastStatus = HOST_STATUS.pending; throw new Error("Host call is pending"); }
      if (!slot.outcome.ok) { lastStatus = slot.outcome.status; throw new Error("Host call failed"); }
      lastStatus = HOST_STATUS.success;
      return slot.outcome.bytes.slice();
    },
    copy(id, destination) {
      const slot = slots.get(id >>> 0);
      if (!slot) { lastStatus = HOST_STATUS.missing; return -1; }
      if (!slot.outcome) { lastStatus = HOST_STATUS.pending; return -1; }
      if (!slot.outcome.ok) { lastStatus = slot.outcome.status; return -1; }
      if (slot.outcome.bytes.length > destination.length) {
        lastStatus = HOST_STATUS.bufferTooSmall;
        return -1;
      }
      destination.set(slot.outcome.bytes);
      lastStatus = HOST_STATUS.success;
      return slot.outcome.bytes.length;
    },
    drop(id) {
      available();
      const slot = slots.get(id >>> 0);
      slot?.controller?.abort(new DOMException("Host call dropped", "AbortError"));
      slots.delete(id >>> 0);
      lastStatus = HOST_STATUS.success;
    },
    lastStatus() { return lastStatus; },
    refuse(status) {
      available();
      lastStatus = status;
      return -1;
    },
    async pump() {
      available();
      const pending = [...slots].filter(([, slot]) => !slot.outcome && !slot.performing);
      const running = [...slots.values()].filter((slot) => slot.performing).length;
      const picked = pending.slice(0, grant.maxConcurrent - running);
      await Promise.all(picked.map(async ([id, slot]) => {
        slot.performing = true;
        const controller = new AbortController();
        slot.controller = controller;
        let timeout;
        const deadline = new Promise((_, reject) => {
          timeout = setTimeout(() => {
            const error = new DOMException("Host call timed out", "TimeoutError");
            controller.abort(error);
            reject(error);
          }, grant.timeoutMs);
        });
        try {
          const answer = await Promise.race([
            grant.callbacks[slot.name](slot.payload.slice(), { signal: controller.signal }),
            deadline,
          ]);
          const bytes = answer === undefined ? new Uint8Array() : bytesOf(answer);
          complete(id, bytes.length <= grant.maxResponseBytes
            ? { ok: true, bytes } : { ok: false, status: HOST_STATUS.ioFailed });
        } catch {
          complete(id, { ok: false, status: HOST_STATUS.ioFailed });
        } finally {
          clearTimeout(timeout);
        }
      }));
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const slot of slots.values()) slot.controller?.abort(new DOMException("Host bridge disposed", "AbortError"));
      slots.clear();
    },
  });
}

/** Standard one-shot browser stage callbacks. The host still decides to grant
 * them; the bridge never calls the Fullscreen API without registration. */
export function browserFullscreenCallbacks(element, document = element?.ownerDocument ?? globalThis.document) {
  if (!element || !document) throw new TypeError("A stage element and document are required");
  const state = async () => new Uint8Array([document.fullscreenElement === element ? 1 : 0]);
  return Object.freeze({
    "stage.fullscreen.enter": async () => {
      if (typeof element.requestFullscreen !== "function") throw new Error("Full screen is unavailable");
      if (document.fullscreenElement !== element) await element.requestFullscreen();
      return state();
    },
    "stage.fullscreen.exit": async () => {
      if (document.fullscreenElement && typeof document.exitFullscreen === "function") {
        await document.exitFullscreen();
      }
      return state();
    },
    "stage.fullscreen.status": state,
  });
}
