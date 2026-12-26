const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const MESSAGE_BYTES = 65_536;
const QUEUE = 32;
const encoder = new TextEncoder();
const handleCounters = new WeakMap();
const shared = buffer => Object.prototype.toString.call(buffer) === "[object SharedArrayBuffer]";

export function copyWorkerModules(modules = {}) {
  if (!modules || (Object.getPrototypeOf(modules) !== Object.prototype && Object.getPrototypeOf(modules) !== null)) {
    throw new TypeError("workerModules must be a map of names to Uint8Array WASM bytes");
  }
  return new Map(Object.entries(modules).map(([name, bytes]) => {
    if (!NAME.test(name)) throw new TypeError(`Invalid worker module name: ${name}`);
    if (!(bytes instanceof Uint8Array) || shared(bytes.buffer)) {
      throw new TypeError(`Worker module ${name} must contain non-shared Uint8Array WASM bytes`);
    }
    if (!WebAssembly.validate(bytes)) throw new TypeError(`Worker module ${name} is not valid WASM`);
    return [name, new Uint8Array(bytes)];
  }));
}

export function createScriptWorkers({
  owner = {}, modules, bundled, memory, charge, readString, budgets, workerFactory,
}) {
  if (workerFactory !== undefined && typeof workerFactory !== "function") {
    throw new TypeError("workerFactory must create an isolated Worker");
  }
  const registered = new Map([...copyWorkerModules(bundled), ...copyWorkerModules(modules)]), slots = new Map();
  const handles = handleCounters.get(owner) ?? { next: 1 };
  handleCounters.set(owner, handles);
  const get = handle => {
    const slot = slots.get(handle);
    if (!slot) throw new Error(`Invalid worker handle: ${handle}`);
    return slot;
  };
  const bytes = (ptr, length, capacity = length) => {
    if (!Number.isInteger(length) || length < 0 || length > MESSAGE_BYTES) {
      throw new Error("Worker message exceeds the 64 KiB byte limit");
    }
    const buffer = memory()?.buffer;
    if (shared(buffer)) throw new Error("Worker transport cannot use shared memory");
    if (!Number.isInteger(ptr) || ptr < 0 || !buffer || ptr + capacity > buffer.byteLength) {
      throw new Error("Worker memory range is out of bounds");
    }
    charge(64 + length);
    return new Uint8Array(buffer, ptr, length);
  };
  // A module name is a guest string: the Player decodes it with la-script's
  // rules, so this transport keeps no decoder of its own (CQ72). The range
  // check and the transport charge stay here, where every worker read pays
  // them.
  const text = (ptr, length) => {
    bytes(ptr, length);
    const value = readString(ptr, length);
    if (value === null) throw new Error("Worker module name must be UTF-8");
    return value;
  };
  const close = slot => {
    slot.worker.onmessage = null;
    slot.worker.onerror = null;
    slot.worker.onmessageerror = null;
    slot.worker.terminate();
  };
  const fail = (slot, error) => {
    if (slot.stopped) return;
    slot.stopped = true;
    slot.failure = encoder.encode(String(error?.message ?? error).slice(0, 16_384));
    close(slot);
  };
  return {
    imports: {
      workerSpawn(ptr, length) {
        if (length < 1 || length > 64) throw new Error("Invalid worker module name");
        const name = text(ptr, length);
        if (!NAME.test(name)) throw new Error("Invalid worker module name");
        const module = registered.get(name);
        if (!module) throw new Error(`Worker module is not registered: ${name}`);
        if (slots.size >= 4) throw new Error("Worker limit reached: at most 4 unreleased handles per scene");
        if (workerFactory === undefined && typeof Worker !== "function") throw new Error("Web Workers are unavailable in this host");
        if (handles.next > 0x7fffffff) throw new Error("Worker handles exhausted");
        const worker = workerFactory ? workerFactory() :
          new Worker(new URL("./script-worker.js", import.meta.url), { type: "module", name: `LittleScript:${name}` });
        if (!worker || typeof worker.postMessage !== "function" || typeof worker.terminate !== "function") {
          throw new TypeError("workerFactory must return a Worker");
        }
        const handle = handles.next++;
        const slot = { worker, queue: [], pending: 0, payload: new Uint8Array(), stopped: false, failure: null, reportedStop: false };
        slots.set(handle, slot);
        worker.onmessage = ({ data }) => {
          if (!slots.has(handle) || slot.stopped) return;
          if (data?.type === "ack" && slot.pending > 0) slot.pending--;
          else if (data?.type === "message" && data.bytes instanceof Uint8Array &&
              data.bytes.length <= MESSAGE_BYTES && slot.queue.length < QUEUE) {
            slot.queue.push(data.bytes);
          } else if (data?.type === "failed") fail(slot, data.message);
          else fail(slot, "Invalid worker transport packet");
        };
        worker.onerror = event => { event.preventDefault(); fail(slot, event.message || "Worker failed to start"); };
        worker.onmessageerror = () => fail(slot, "Worker message could not be decoded");
        try {
          worker.postMessage({ type: "init", bytes: module, setup: budgets.setup, action: budgets.action });
        } catch (error) {
          slots.delete(handle);
          close(slot);
          throw error;
        }
        return handle;
      },
      workerPostMessage(handle, ptr, length) {
        const slot = get(handle);
        if (slot.stopped) throw new Error("Worker is stopped");
        if (slot.pending >= QUEUE) throw new Error("Worker input queue is full (32 messages including in-flight packets)");
        const payload = bytes(ptr, length).slice();
        slot.worker.postMessage({ type: "message", bytes: payload });
        slot.pending++;
      },
      workerPoll(handle) {
        charge(64);
        const slot = get(handle);
        slot.payload = new Uint8Array();
        if (slot.queue.length) {
          slot.payload = slot.queue.shift();
          if (!slot.stopped) slot.worker.postMessage({ type: "credit" });
          return 1;
        }
        if (slot.failure !== null) {
          slot.payload = slot.failure;
          slot.failure = null;
          return 2;
        }
        if (slot.stopped && !slot.reportedStop) {
          slot.reportedStop = true;
          return 3;
        }
        return 0;
      },
      workerMessageLength(handle) {
        charge(64);
        return get(handle).payload.length;
      },
      workerReadMessage(handle, ptr, capacity) {
        const payload = get(handle).payload;
        if (!Number.isInteger(capacity) || capacity < payload.length) throw new Error("Worker message buffer is too short");
        bytes(ptr, payload.length, capacity).set(payload);
        return payload.length;
      },
      workerTerminate(handle) {
        charge(64);
        const slot = get(handle);
        slots.delete(handle);
        close(slot);
        slot.queue.length = 0;
        slot.payload = new Uint8Array();
      },
    },
    dispose() {
      for (const slot of slots.values()) close(slot);
      slots.clear();
    },
  };
}
