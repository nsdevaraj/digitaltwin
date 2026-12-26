import { detachJson, INVALIDATION_CODES } from "./session-state.js";

export const DATA_STORAGE_LIMITS = Object.freeze({ bytes: 2 * 1024 * 1024, valueBytes: 1024 * 1024, keys: 128, keyLength: 256, namespaceLength: 4096 });
const FORMAT = "littlea-data-storage";
const encoder = new TextEncoder();
// Store failures carry a stable `code` that script-host.js's storageIo maps
// onto ABI statuses: limit → LimitExceeded, conflict → Busy, missing →
// MissingKey, anything else → IoFailed.
const failure = (message, code) => {
  const error = new Error(message);
  if (code) error.code = code;
  return error;
};
// storageKeys publishes sorted keys; native sorts by UTF-8 bytes, so the
// listing order matches across hosts even for astral-plane keys.
const byUtf8 = (a, b) => {
  const x = encoder.encode(a), y = encoder.encode(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
};
const boundedName = (value, limit, label) => {
  if (typeof value !== "string" || !value.length || encoder.encode(value).length > limit) {
    throw new TypeError(`${label} must contain 1-${limit} UTF-8 bytes`);
  }
};
// Every budget a refusal names is the one the comparison above it enforces. The
// numbers used to be retyped into these strings, so a limit change moved the
// check and left the sentence behind (D14-34).
const mebibytes = (bytes) => bytes % (1024 * 1024) === 0
  ? `${bytes / (1024 * 1024)} MiB`
  : `${bytes} bytes`;
const detach = (value) => {
  const copy = detachJson(value);
  if (encoder.encode(JSON.stringify(copy)).length > DATA_STORAGE_LIMITS.valueBytes) {
    throw failure(`Stored value exceeds ${mebibytes(DATA_STORAGE_LIMITS.valueBytes)}`, "limit");
  }
  return copy;
};

/** One bounded origin-local namespace. Refresh explicitly after another writer
 * changes it; malformed data is preserved until an explicit clear. */
export function createDataStore(namespace, storage) {
  boundedName(namespace, DATA_STORAGE_LIMITS.namespaceLength, "Storage namespace");
  const key = `littlea-data-v1:${namespace}`;
  let baseline;
  let cache;
  const access = (operation, ...args) => {
    try {
      const backend = typeof storage === "function" ? storage() : storage;
      if (!backend || typeof backend[operation] !== "function") throw new Error("Storage backend is unavailable");
      // A backend over a `Map` answers `undefined` where Web Storage answers `null`.
      return backend[operation](key, ...args) ?? null;
    } catch (cause) {
      throw new Error(`Persistent data ${operation} failed: ${cause?.message ?? cause}`, { cause });
    }
  };
  const byteLength = (raw) => raw === null ? 0 : encoder.encode(raw).length;
  const parse = (raw) => {
    if (raw === null) return { raw: null, utf8Bytes: 0, entries: Object.create(null) };
    if (typeof raw !== "string") throw failure(`Persistent data is unreadable: the storage backend answered ${typeof raw}, not a string`);
    const utf8Bytes = byteLength(raw);
    if (utf8Bytes > DATA_STORAGE_LIMITS.bytes) throw failure(`Persistent data exceeds ${mebibytes(DATA_STORAGE_LIMITS.bytes)}`, "limit");
    let document;
    try { document = JSON.parse(raw); }
    catch (cause) { throw new Error("Persistent data is not valid JSON", { cause }); }
    if (!document || Object.keys(document).length !== 4 || document.format !== FORMAT ||
        document.version !== 1 || document.namespace !== namespace || !document.entries ||
        typeof document.entries !== "object" || Array.isArray(document.entries)) throw new Error("Unsupported persistent data document");
    const entries = Object.entries(document.entries);
    if (entries.length > DATA_STORAGE_LIMITS.keys) throw failure(`Persistent data exceeds ${DATA_STORAGE_LIMITS.keys} keys`, "limit");
    for (const [name, value] of entries) {
      boundedName(name, DATA_STORAGE_LIMITS.keyLength, "Storage key");
      detach(value);
    }
    return { raw, utf8Bytes, entries: Object.assign(Object.create(null), document.entries) };
  };
  const current = () => {
    const raw = access("getItem");
    if (baseline !== undefined && baseline !== raw) throw failure("Persistent data changed in another writer; refresh before retrying", "conflict");
    if (cache && cache.raw === raw) return cache.entries;
    cache = parse(raw);
    baseline = raw;
    return cache.entries;
  };
  const commit = (entries) => {
    if (Object.keys(entries).length > DATA_STORAGE_LIMITS.keys) throw failure(`Persistent data exceeds ${DATA_STORAGE_LIMITS.keys} keys`, "limit");
    const raw = JSON.stringify({ format: FORMAT, version: 1, namespace, entries });
    const utf8Bytes = byteLength(raw);
    if (utf8Bytes > DATA_STORAGE_LIMITS.bytes) throw failure(`Persistent data exceeds ${mebibytes(DATA_STORAGE_LIMITS.bytes)}`, "limit");
    if (access("getItem") !== baseline) throw failure("Persistent data changed in another writer; refresh before retrying", "conflict");
    access("setItem", raw);
    baseline = raw;
    cache = { raw, utf8Bytes, entries };
  };
  return Object.freeze({
    namespace,
    refresh() {
      const raw = access("getItem");
      baseline = raw;
      cache = parse(raw);
      return Object.keys(cache.entries).sort(byUtf8);
    },
    keys() { return Object.keys(current()).sort(byUtf8); },
    has(name) {
      boundedName(name, DATA_STORAGE_LIMITS.keyLength, "Storage key");
      return Object.hasOwn(current(), name);
    },
    read(name) {
      boundedName(name, DATA_STORAGE_LIMITS.keyLength, "Storage key");
      const entries = current();
      if (!Object.hasOwn(entries, name)) throw failure(`No persistent data for key ${name}`, "missing");
      return detach(entries[name]);
    },
    write(name, value) {
      boundedName(name, DATA_STORAGE_LIMITS.keyLength, "Storage key");
      const copy = detach(value);
      const entries = Object.assign(Object.create(null), current());
      entries[name] = copy;
      commit(entries);
    },
    remove(name) {
      boundedName(name, DATA_STORAGE_LIMITS.keyLength, "Storage key");
      const entries = current();
      const existed = Object.hasOwn(entries, name);
      if (existed) {
        const updated = Object.assign(Object.create(null), entries);
        delete updated[name];
        commit(updated);
      }
      return existed;
    },
    clear() {
      const raw = access("getItem");
      if (baseline !== undefined && raw !== baseline) throw failure("Persistent data changed in another writer; refresh before clearing", "conflict");
      access("removeItem");
      baseline = null;
      cache = { raw: null, utf8Bytes: 0, entries: Object.create(null) };
    },
    bytes() {
      const raw = access("getItem");
      if (raw === null) return 0;
      return cache && cache.raw === raw ? cache.utf8Bytes : byteLength(raw);
    },
  });
}

/** Loads go through native atomic JSON validation and record the loaded value,
 * not a future storage read. Replaying cannot write to persistent storage. */
export function validateDataStorageOptions(options) {
  if (!options || typeof options !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(options)) ||
      Reflect.ownKeys(options).some((key) => !["namespace", "backend"].includes(key))) throw new TypeError("Invalid persistent data options");
  const namespace = options.namespace;
  boundedName(namespace, DATA_STORAGE_LIMITS.namespaceLength, "Storage namespace");
  return Object.freeze({ namespace, backend: options.backend });
}

/** `store` hands in an already-created store (the script host shares it);
 * without one a fresh store is built for this binding alone. */
export function bindDataStorage(session, options, defaultStorage, store) {
  validateDataStorageOptions(options);
  const data = store ?? createDataStore(options.namespace, options.backend ?? defaultStorage);
  const available = () => {
    if (session.disposed || session.failed) throw new Error("LAX session is unavailable");
  };
  return Object.freeze({
    namespace: data.namespace,
    ...Object.fromEntries(["refresh", "keys", "has", "read", "write", "remove", "clear"].map((name) => [
      name, (...args) => { available(); return data[name](...args); },
    ])),
    save(key, path = "") { available(); data.write(key, session.readData(path)); },
    load(key, path = "") { available(); session.writeData(path, data.read(key)); },
  });
}

/** The first ledger version that holds what storage told a script. */
const ANSWERS_SINCE = 13;

/** The stored document as it is at the first look, and from then on a copy nobody else sees. */
function copyOf(storage) {
  let raw;
  return {
    getItem(key) {
      if (raw === undefined) raw = (typeof storage === "function" ? storage() : storage).getItem(key);
      return raw;
    },
    setItem(_, value) { raw = value; },
    removeItem() { raw = null; },
  };
}

/**
 * The store a session's script is given. Live, it is `store` (null without a grant), and
 * the ledger learns every answer that is not the one the script last had to the same
 * question. While `saved` is replayed the script hears those answers, wherever it runs, and
 * nothing it writes is stored; `goLive` ends that. A save from before answers were recorded
 * has none, so it replays on a copy of what is stored now.
 *
 * An answer is placed by the commands before it and by how often its question had been asked
 * since the last one. One that the replay did not ask for there holds from the next command on.
 */
export function journalStorage(ledger, store, { saved = null, grant = null, backend } = {}) {
  let source = store, answers = null, lost = null;
  if (saved && saved.version >= ANSWERS_SINCE) answers = recordedAnswers(saved.commands);
  else if (saved && store) source = createDataStore(grant.namespace, copyOf(grant.backend ?? backend));
  const told = new Map(), asked = new Map();
  let recorded = 0, place = -1;
  const ask = (method, key, live) => {
    // A recording that was given up learns nothing more.
    if (ledger.reason && !answers) return live();
    const now = ledger.commandCount - recorded;
    if (now !== place) { place = now; asked.clear(); }
    const question = `${method}\0${key}`, turn = asked.get(question) ?? 0;
    asked.set(question, turn + 1);
    let answer;
    if (answers) {
      answer = answers(place, question, turn);
      if (!answer) {
        lost = new Error(`The snapshot did not record what storage answers to ${method} ${JSON.stringify(key)}`);
        throw lost;
      }
    } else {
      try { answer = [true, live()]; }
      catch (error) { answer = [false, error?.code ?? "failed"]; }
    }
    const text = JSON.stringify(answer);
    if (told.get(question) !== text) {
      ledger.record(["storage", method, key, turn, ...answer]);
      recorded++;
      told.set(question, text);
    }
    if (!answer[0]) throw failure(`Persistent data ${method} was refused: ${answer[1]}`, answer[1]);
    return answer[1];
  };
  return Object.freeze({
    granted: () => ask("granted", "", () => source !== null),
    bytes: () => ask("bytes", "", () => source.bytes()),
    keys: () => ask("keys", "", () => source.keys()),
    read: (key) => ask("read", key, () => {
      const value = source.read(key);
      // The embedder may keep any JSON here. A script is only ever given text.
      if (typeof value !== "string") throw failure("Stored value is not text");
      return value;
    }),
    write: (key, value) => { ask("write", key, () => { source.write(key, value); return null; }); },
    remove: (key) => { ask("remove", key, () => { source.remove(key); return null; }); },
    clear: () => { ask("clear", "", () => { source.clear(); return null; }); },
    /**
     * The replay is over. Its session can be saved again unless the ledger is full. That is
     * no reason to refuse a save from before answers were recorded: they are what filled it.
     */
    goLive() {
      if (lost) throw lost;
      const filled = source !== store && ledger.reasonCode === INVALIDATION_CODES.LIMIT_EXCEEDED;
      if (ledger.reason && !filled) throw new Error(ledger.reason);
      answers = null;
      source = store;
    },
  });
}

/** What the script hears at a place in the replay of `commands`, or undefined for nothing recorded. */
function recordedAnswers(commands) {
  const places = new Map(), heard = new Map();
  let count = 0, passed = 0;
  for (const [name, ...args] of commands) {
    if (name !== "storage") { count++; continue; }
    const [method, key, turn, ok, value] = args;
    if (!places.has(count)) places.set(count, []);
    places.get(count).push({ question: `${method}\0${key}`, turn, answer: [ok, value] });
  }
  return (place, question, turn) => {
    for (; passed < place; passed++) {
      for (const entry of places.get(passed) ?? []) heard.set(entry.question, entry.answer);
      places.delete(passed);
    }
    const here = places.get(place)?.find((entry) => entry.question === question && entry.turn === turn);
    if (here) heard.set(question, here.answer);
    return heard.get(question);
  };
}
