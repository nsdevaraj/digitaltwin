import { detachJson } from "./session-state.js";

export const NETWORK_LIMITS = Object.freeze({
  maxResponseBytes: 1024 * 1024, maxRequestBytes: 256 * 1024, maxConcurrent: 8, timeoutMs: 30_000,
  // A fetched image answers la-assets' inline budget, not the JSON one: an
  // inlined image is charged MAX_INLINE_TOTAL_BYTES
  // (crates/la-assets/src/inline.rs), and the Player's own decoder ceiling
  // (MAX_IMAGE_BUFFER_BYTES, crates/la-assets/src/image.rs) is 64 MiB of
  // already-decoded pixels, far above what a scene may pull over the wire.
  maxImageBytes: 8 * 1024 * 1024,
});
// What a grant gets when it does not say; the other limits default to their ceilings.
const NETWORK_DEFAULTS = Object.freeze({ maxConcurrent: 4, timeoutMs: 10_000 });
const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const encoder = new TextEncoder();
const record = (value, keys, label) => {
  if (!value || typeof value !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
      Reflect.ownKeys(value).some((key) => !keys.includes(key))) throw new TypeError(`Invalid ${label}`);
};
const httpUrl = (value) => {
  if (typeof value !== "string" || value.length > 4096 || /[\s\\\u0000-\u001f\u007f]/.test(value)) {
    throw new TypeError("Expected a bounded absolute HTTP(S) URL");
  }
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password || url.hash) {
    throw new TypeError("Expected HTTP(S) without credentials or fragments");
  }
  return url;
};

/** A response's body, counted as it arrives: refused on its declared length, or
 *  on the first byte past `maxBytes`, and then cancelled rather than left to go
 *  on arriving. */
export async function readBounded(response, maxBytes, label) {
  const refuse = () => new RangeError(`${label} response exceeds byte limit`);
  const declared = response.headers.get("Content-Length");
  if (!response.body) throw new Error(`${label} response has no body`);
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0, done = false;
  try {
    if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) throw refuse();
    for (;;) {
      const next = await reader.read();
      if (next.done) { done = true; break; }
      size += next.value.byteLength;
      if (size > maxBytes) throw refuse();
      chunks.push(next.value);
    }
  } finally {
    if (!done) void reader.cancel?.().catch(() => {});
    reader.releaseLock();
  }
  const answer = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) { answer.set(chunk, at); at += chunk.byteLength; }
  return answer;
}

/** One bounded request against a `network` grant: the URL shape and grant
 *  checks, then no redirects, no cookies, no referrer, no cache and
 *  `readBounded`'s byte ceiling, all under a deadline. `session.network`, a
 *  scene's image `src` and LittleScript `netFetch` go through it; the media
 *  host's URL sounds and clips ask for no grant and do not. It answers opaque bytes; the `responds` hook
 *  is where the JSON path enforces its MIME type before the body is read, and
 *  `label` names the ceiling and deadline in the message the caller reports. */
/** Whether `grant` lets `method` reach `url`: its exact origin and path, any query. */
export function isGranted(grant, url, method = "GET") {
  const http = httpUrl(url);
  return Boolean(grant?.allow?.some((entry) => entry.origin === http.origin && entry.path === http.pathname &&
    entry.methods.includes(method)));
}

export async function fetchBounded(url, {
  grant, method = "GET", headers, body, signal = null, responds = null, pending = null,
  label = "HTTP", maxBytes = grant?.maxResponseBytes ?? NETWORK_LIMITS.maxResponseBytes,
  timeoutMs = grant?.timeoutMs ?? NETWORK_LIMITS.timeoutMs,
} = {}) {
  const http = httpUrl(url);
  if (!isGranted(grant, url, method)) {
    throw new Error("HTTP endpoint or method is not granted");
  }
  signal?.throwIfAborted();
  if (pending !== null && pending.size >= (grant.maxConcurrent ?? NETWORK_LIMITS.maxConcurrent)) {
    throw new Error("Network concurrency limit exceeded");
  }
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", abort, { once: true });
  if (pending !== null) pending.add(controller);
  const timeout = setTimeout(
    () => controller.abort(new DOMException(`${label} timed out`, "TimeoutError")), timeoutMs);
  try {
    const response = await fetch(http.href, {
      method, headers, body, signal: controller.signal, redirect: "error",
      credentials: "omit", referrerPolicy: "no-referrer", mode: "cors", cache: "no-store",
    });
    if (!response.ok) throw new Error(`HTTP request failed (${response.status})`);
    responds?.(response);
    const answer = await readBounded(response, maxBytes, label);
    controller.signal.throwIfAborted();
    return answer;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
    if (pending !== null) pending.delete(controller);
    // Also cancel unread bodies after a status, MIME, encoding or size failure.
    controller.abort();
  }
}

/** Exact origin + pathname grants; query strings are permitted, redirects never are. */
export function validateNetworkOptions(options) {
  // `fetchImageBytes` is listed because a host is handed the validated grant,
  // not the literal it wrote: `bindNetwork` re-validates that grant, so it must
  // round-trip. A caller that supplies its own is reading a granted endpoint
  // through the ceiling this module sets anyway, so the value is never kept.
  record(options, ["allow", ...Object.keys(NETWORK_LIMITS), "fetchImageBytes"], "network grant");
  if (!Array.isArray(options.allow) || options.allow.length > 64) throw new TypeError("Expected at most 64 network grants");
  const allow = options.allow.map((entry) => {
    record(entry, ["origin", "path", "methods"], "network endpoint grant");
    const origin = httpUrl(entry.origin);
    if (origin.origin !== entry.origin) throw new TypeError("Network grant origin must be an exact HTTP(S) origin");
    if (typeof entry.path !== "string" || !entry.path.startsWith("/") ||
        httpUrl(`${origin.origin}${entry.path}`).pathname !== entry.path) throw new TypeError("Expected an exact network pathname");
    const methods = entry.methods ?? ["GET"];
    if (!Array.isArray(methods) || !methods.length || methods.length > METHODS.size ||
        methods.some((method) => !METHODS.has(method))) throw new TypeError("Unsupported network grant method");
    return Object.freeze({ origin: origin.origin, path: entry.path, methods: Object.freeze([...methods]) });
  });
  const limits = {};
  for (const [name, maximum] of Object.entries(NETWORK_LIMITS)) {
    const value = options[name] ?? NETWORK_DEFAULTS[name] ?? maximum;
    if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new RangeError(`${name} must be between 1 and ${maximum}`);
    limits[name] = value;
  }
  const grant = { allow: Object.freeze(allow), ...limits };
  // A validated grant is this host's whole network capability: `mx:Data` binds
  // it, LittleScript `netFetch` reads its limits from it, and a scene-authored
  // image `src` answers through it — so a session that was never given a
  // `network` option holds nothing that can reach the wire for an image. Kept
  // non-enumerable, so the grant still spreads and serializes as its data.
  Object.defineProperty(grant, "fetchImageBytes", {
    enumerable: false,
    value: (url, { signal = null } = {}) => fetchBounded(url, {
      grant, maxBytes: grant.maxImageBytes, timeoutMs: grant.timeoutMs,
      label: "Image fetch", signal,
    }),
  });
  return Object.freeze(grant);
}

export function bindNetwork(session, options) {
  const grant = validateNetworkOptions(options);
  const pending = new Set();
  let disposed = false;
  const available = () => {
    if (disposed || session.disposed || session.failed) throw new Error("LAX network session is unavailable");
  };
  const request = async (input, options = {}, path) => {
    available();
    record(options, ["method", "headers", "json", "signal"], "JSON request options");
    const method = options.method ?? "GET";
    if (!METHODS.has(method)) throw new TypeError("Unsupported JSON request method");
    if (path !== undefined && (typeof path !== "string" || path.length > 4096)) throw new TypeError("Expected a bounded data path");
    const headers = new Headers({ Accept: "application/json" });
    if (options.headers !== undefined) {
      record(options.headers, Object.keys(options.headers), "JSON request headers");
      if (Object.keys(options.headers).length > 2) throw new TypeError("Only Accept and Content-Type headers are supported");
      for (const [name, value] of Object.entries(options.headers)) {
        if (!["accept", "content-type"].includes(name.toLowerCase()) || typeof value !== "string" ||
            value.length > 256 || /[^\x20-\x7e]/.test(value)) throw new TypeError("Unsupported JSON request header");
        headers.set(name, value);
      }
    }
    let body;
    if (Object.hasOwn(options, "json")) {
      if (method === "GET") throw new TypeError("GET cannot have a JSON body");
      body = JSON.stringify(detachJson(options.json));
      if (encoder.encode(body).length > grant.maxRequestBytes) throw new RangeError("JSON request exceeds byte limit");
      if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    }
    if (headers.has("Content-Type") && !/^application\/(?:json|[a-z0-9!#$&^_.+-]+\+json)(?:;\s*charset=utf-8)?$/i.test(headers.get("Content-Type"))) {
      throw new TypeError("JSON requests require a JSON Content-Type");
    }
    const signal = options.signal;
    if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TypeError("Expected an AbortSignal");
    try {
      // The shape, grant, concurrency, deadline and byte cap all live in the
      // one fetch the image queue and LittleScript `netFetch` share; only the
      // JSON reading — its MIME gate, its decoder, its parse — is this path's.
      const bytes = await fetchBounded(input, {
        grant, method, headers, body, signal, pending, label: "JSON",
        responds: (response) => {
          const mime = response.headers.get("Content-Type")?.split(";")[0].trim();
          if (!mime || !/^application\/(?:json|[a-z0-9!#$&^_.+-]+\+json)$/i.test(mime)) {
            throw new Error("HTTP response is not JSON");
          }
        },
      });
      const value = detachJson(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
      available();
      if (path !== undefined) session.writeData(path, value);
      return value;
    } catch (cause) {
      // Native WASM validation can throw a string instead of an Error.
      throw cause instanceof Error ? cause : new Error(String(cause), { cause });
    }
  };
  return Object.freeze({
    requestJson(url, options) { return request(url, options); },
    async loadJson(url, path, options) {
      if (typeof path !== "string") throw new TypeError("Expected a data path");
      return request(url, options, path);
    },
    get pending() { return pending.size; },
    dispose() {
      disposed = true;
      for (const controller of pending) controller.abort(new DOMException("LAX session disposed", "AbortError"));
    },
  });
}
