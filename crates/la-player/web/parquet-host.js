// Parquet for a scene: DuckDB in WebAssembly, behind the host calls of ABI 52 (host-bridge.js).
//
// A scene asks by name, `hostCall("parquet.ask", json)`, and the page decides what each name means, so a scene never
// brings SQL of its own. The engine is large, so a page that needs it hosts it: `assets` is a folder with
// duckdb.mjs, duckdb-browser-eh.worker.js, duckdb-eh.wasm and extensions/, all of the page's own origin. Without
// `extensions/` DuckDB would fetch its Parquet reader from another server the first time a file is read.

/** @typedef {{ addFile(path: string, bytes: Uint8Array): Promise<void>, dropFile(path: string): Promise<void>, run(sql: string, values?: unknown[]): Promise<Record<string, unknown>[]>, close(): Promise<void> }} ParquetEngine */

const quoted = (text) => `'${String(text).replaceAll("'", "''")}'`;

/** What Arrow gives for a cell, as a plain value: whole numbers as Number, and a list as an Array. */
export function plain(value) {
  if (typeof value === "bigint") {
    const small = Number(value);
    if (!Number.isSafeInteger(small)) throw new RangeError("A whole number of the answer is too large; cast it to VARCHAR");
    return small;
  }
  if (value && typeof value === "object" && typeof value[Symbol.iterator] === "function") return Array.from(value, plain);
  return value ?? null;
}

/** Start DuckDB from `assets`, the URL of a folder of this page's own origin. @returns {Promise<ParquetEngine>} */
export async function openParquetEngine({ assets, load = (url) => import(url), makeWorker = (url) => new Worker(url) }) {
  const folder = new URL(assets, globalThis.location?.href);
  if (globalThis.location && folder.origin !== globalThis.location.origin) throw new TypeError("The Parquet engine has to be on the page's own server");
  const at = (name) => new URL(name, folder).href;
  const duck = await load(at("duckdb.mjs"));
  const worker = makeWorker(at("duckdb-browser-eh.worker.js"));
  // A worker whose file is missing says so by an event only, and DuckDB would wait for it for ever.
  const broken = new Promise((_, reject) => worker.addEventListener?.("error", (event) => reject(new Error(`DuckDB's worker did not start: ${event.message || "its file is missing"}`)), { once: true }));
  broken.catch(() => {});
  const db = new duck.AsyncDuckDB(new duck.VoidLogger(), worker);
  try {
    await Promise.race([db.instantiate(at("duckdb-eh.wasm")), broken]);
    const link = await db.connect();
    await link.query(`SET custom_extension_repository = ${quoted(at("extensions").replace(/\/$/, ""))}`);
    // It keeps what it read of each file, also of one that is dropped, so a file for each second would fill the memory.
    await link.query("SET enable_external_file_cache = false");
    let closed = false;
    return Object.freeze({
      async addFile(path, bytes) { await db.registerFileBuffer(path, bytes); },
      async dropFile(path) { await db.dropFile(path); },
      async run(sql, values = []) {
        if (closed) throw new Error("The Parquet engine is closed");
        let table;
        if (values.length) {
          const statement = await link.prepare(sql);
          try { table = await statement.query(...values); } finally { await statement.close(); }
        } else table = await link.query(sql);
        const names = table.schema.fields.map(({ name }) => name);
        return table.toArray().map((row) => Object.fromEntries(names.map((name) => [name, plain(row[name])])));
      },
      async close() { if (closed) return; closed = true; await link.close(); await db.terminate(); },
    });
  } catch (error) { worker.terminate?.(); throw error; }
}

/** The `host.callbacks` that let a scene ask: `answers` has a function for each name, given what the scene sent and an
 *  AbortSignal, that answers with bytes. One question is worked on at a time, because DuckDB has one connection. */
export function parquetCallbacks(answers) {
  let last = Promise.resolve();
  return {
    "parquet.ask": (payload, { signal } = {}) => {
      const turn = last.then(async () => {
        signal?.throwIfAborted();
        const { ask, ...given } = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload));
        if (typeof ask !== "string" || !Object.hasOwn(answers, ask)) throw new Error(`Nothing answers ${JSON.stringify(ask)}`);
        return answers[ask](given, signal);
      });
      last = turn.catch(() => {});
      return turn;
    },
  };
}
