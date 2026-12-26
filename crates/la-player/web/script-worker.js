import { compileMeteredScript, scriptFunctionTypes, FUEL, START } from "./script-meter.js";

const MESSAGE_BYTES = 65_536;
const QUEUE = 32;
let instance, memory, actionBudget, credits = QUEUE, stopped = false;

function run(budget, entry) {
  instance.exports[FUEL].value = BigInt(budget);
  try { return entry(); }
  catch (error) {
    if (instance.exports[FUEL].value < 0n) throw new Error("Worker exhausted its instruction budget");
    throw error;
  }
}

function postMessage(ptr, length) {
  if (!Number.isInteger(length) || length < 0 || length > MESSAGE_BYTES) {
    throw new Error("Worker message exceeds the 64 KiB byte limit");
  }
  const start = ptr >>> 0;
  if (!memory || start + length > memory.buffer.byteLength) throw new Error("Worker memory range is out of bounds");
  if (credits === 0) throw new Error("Worker output queue is full (32 messages including in-flight packets)");
  instance.exports[FUEL].value -= BigInt(64 + length);
  if (instance.exports[FUEL].value < 0n) throw new Error("Worker exhausted its instruction budget");
  const bytes = new Uint8Array(memory.buffer, start, length).slice();
  credits--;
  self.postMessage({ type: "message", bytes });
}

self.onmessage = ({ data }) => {
  if (stopped) return;
  try {
    if (data?.type === "init" && !instance) {
      for (const budget of [data.setup, data.action]) {
        if (!Number.isSafeInteger(budget) || budget < 0) throw new Error("Invalid worker instruction budget");
      }
      const module = compileMeteredScript(data.bytes, { maximumMemoryPages: 2048 });
      for (const entry of WebAssembly.Module.imports(module)) {
        if (entry.kind !== "function" ||
            !(entry.module === "worker" && entry.name === "postMessage") &&
            !(entry.module === "env" && entry.name === "abort")) {
          throw new Error(`Unsupported worker import: ${entry.module}.${entry.name} (${entry.kind})`);
        }
      }
      const types = scriptFunctionTypes(module);
      const signature = (name, type, params, results) => {
        if (!type || type.params.length !== params.length || type.results.length !== results.length ||
            params.some((param, index) => param !== type.params[index]) ||
            results.some((result, index) => result !== type.results[index])) {
          throw new Error(`Invalid worker ${name} signature`);
        }
      };
      for (const { module, name, signature: type } of types.imports) {
        signature(`${module}.${name}`, type, name === "postMessage" ? [0x7f, 0x7f] : [0x7f, 0x7f, 0x7f, 0x7f], []);
      }
      signature("worker_message", types.exports.get("worker_message"), [0x7f, 0x7f], []);
      if (types.exports.has("worker_start")) signature("worker_start", types.exports.get("worker_start"), [], []);
      if (types.exports.has("worker_alloc")) signature("worker_alloc", types.exports.get("worker_alloc"), [0x7f], [0x7f]);
      instance = new WebAssembly.Instance(module, {
        worker: { postMessage },
        env: { abort() { throw new Error("LittleScript worker called abort()"); } },
      });
      memory = instance.exports.memory;
      if (!(memory instanceof WebAssembly.Memory) ||
          (typeof SharedArrayBuffer !== "undefined" && memory.buffer instanceof SharedArrayBuffer)) {
        throw new Error("Worker must export non-shared memory");
      }
      if (typeof instance.exports.worker_message !== "function" || instance.exports.worker_message.length !== 2) {
        throw new Error("Worker must export worker_message(ptr: i32, len: i32)");
      }
      actionBudget = data.action;
      run(data.setup, () => {
        instance.exports[START]?.();
        instance.exports.worker_start?.();
      });
    } else if (data?.type === "message" && instance) {
      if (!(data.bytes instanceof Uint8Array) || data.bytes.length > MESSAGE_BYTES) {
        throw new Error("Invalid worker input message");
      }
      run(actionBudget, () => {
        const ptr = (instance.exports.worker_alloc?.(data.bytes.length) ?? 0) >>> 0;
        if (ptr + data.bytes.length > memory.buffer.byteLength) throw new Error("Worker message allocation is out of bounds");
        new Uint8Array(memory.buffer, ptr, data.bytes.length).set(data.bytes);
        instance.exports.worker_message(ptr, data.bytes.length);
      });
      self.postMessage({ type: "ack" });
    } else if (data?.type === "credit" && instance && credits < QUEUE) credits++;
    else throw new Error("Invalid worker transport packet");
  } catch (error) {
    stopped = true;
    // Terminal notification has a reserved transport slot, independent of data credits.
    self.postMessage({ type: "failed", message: String(error?.message ?? error).slice(0, 16_384) });
    self.close();
  }
};
