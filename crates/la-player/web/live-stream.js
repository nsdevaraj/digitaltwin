/**
 * Watching a live stream over WHEP (ADR-058). A scene names a path such as
 * `live/show`; the host's grant names the media server and supplies tokens,
 * and nothing is opened without a grant. The media server is MediaMTX, whose
 * WHEP endpoint for a path is `<server>/<path>/whep`.
 */
import { isLivePath } from "./live-path.js";

/**
 * @typedef {object} LiveGrant
 * @property {string} server The media server's WebRTC address, e.g. `http://127.0.0.1:8889`.
 * @property {(path: string, action: "read" | "publish") => string | Promise<string>} [token]
 *   Fetches a token for one path and action (`tools/media-server.mjs` grants them).
 * @property {RTCIceServer[]} [iceServers] STUN/TURN servers for the connection.
 */

/** Check a host's grant once, when it is handed over; `null` means none. */
export function liveGrant(grant) {
  if (grant == null) return null;
  let server;
  try {
    server = new URL(grant.server);
  } catch {
    throw new TypeError(`LittleA: a live grant names its server as a URL, not ${JSON.stringify(grant?.server)}.`);
  }
  if (server.protocol !== "http:" && server.protocol !== "https:") {
    throw new TypeError(`LittleA: a live server is an http or https address, not ${server.protocol}.`);
  }
  if (grant.token !== undefined && typeof grant.token !== "function") {
    throw new TypeError("LittleA: a live grant's token is a function (path, action) returning a token.");
  }
  return {
    server: server.href.replace(/\/+$/, ""),
    token: grant.token,
    iceServers: Array.isArray(grant.iceServers) ? grant.iceServers : [],
  };
}

/** The WHEP address of `path` on the granted server. */
export function whepUrl(grant, path) {
  if (!isLivePath(path)) throw new Error(`LittleA: ${JSON.stringify(path)} is not a live path such as "live/show".`);
  return `${grant.server}/${path}/whep`;
}

/** The WHIP address a broadcast publishes `path` to. */
export function whipUrl(grant, path) {
  if (!isLivePath(path)) throw new Error(`LittleA: ${JSON.stringify(path)} is not a live path such as "live/show".`);
  return `${grant.server}/${path}/whip`;
}

/**
 * Watch `path` for as long as it is wanted. `onStream` gets the MediaStream to
 * show as soon as a track arrives. `onFact(fact, atMs)` hears what is seen of
 * the stream, on `now`'s clock: `"opened"` when the watch begins, `"picture"`
 * when pictures start to arrive, `"quiet"` when they stop and `"closed"` when a
 * connection is gone, whether or not it showed a picture. What that makes of
 * the stream is the Player's to say (`observeStream`): `onFact` answers with
 * its `waitMs`, and once pictures have been quiet that long hears `"nothing"`,
 * the time alone. A stream that is not live yet, or that ended, is tried again
 * with backoff, so a publisher that comes (back) is picked up. A server that
 * refuses the token is reported to `onError` once and not retried: the grant
 * does not cover the path. Nor is a connection this host cannot build, which a
 * second attempt would build no better.
 * `iceTransportPolicy` restricts the route to `"relay"` (TURN); it may also be a
 * function of no arguments, asked per attempt, for a caller that only falls back
 * to the relay after a direct route has failed.
 */
export function watchLiveStream({
  grant,
  path,
  onStream,
  onFact,
  onError,
  iceTransportPolicy = undefined,
  fetch: fetchImpl = globalThis.fetch?.bind(globalThis),
  RTCPeerConnection: Peer = globalThis.RTCPeerConnection,
  MediaStream: Stream = globalThis.MediaStream,
  setTimeout: later = globalThis.setTimeout.bind(globalThis),
  clearTimeout: cancel = globalThis.clearTimeout.bind(globalThis),
  retryMs = [1000, 2000, 5000],
  gatherMs = 1000,
  now = () => globalThis.performance.now(),
}) {
  const endpoint = whepUrl(grant, path);
  let disposed = false;
  let peer = null;
  let session = null;
  let attempt = 0;
  let retry = null;
  let look = null;

  const saw = (fact) => (disposed ? undefined : onFact?.(fact, now()));
  // The browser says when pictures stop and not when each arrives, so the time
  // is looked at only while they are quiet. A timer may fire early: the answer
  // then names what is left of the wait.
  const lookIn = (waitMs) => {
    cancel(look);
    look = typeof waitMs === "number" ? later(() => {
      look = null;
      lookIn(saw("nothing"));
    }, waitMs) : null;
  };
  const schedule = () => {
    if (disposed) return;
    const delay = retryMs[Math.min(attempt, retryMs.length - 1)];
    attempt += 1;
    retry = later(() => {
      retry = null;
      connect();
    }, delay);
  };
  const endSession = ({ url, headers }) => {
    fetchImpl(url, { method: "DELETE", headers, keepalive: true }).catch(() => {});
  };
  const hangUp = () => {
    lookIn(null);
    if (peer) {
      peer.ontrack = null;
      peer.onconnectionstatechange = null;
      peer.close();
      peer = null;
    }
    if (session) {
      endSession(session);
      session = null;
    }
  };
  const end = () => {
    hangUp();
    saw("closed");
    schedule();
  };
  const gathered = (pc) => new Promise((resolve) => {
    if (pc.iceGatheringState === "complete") return resolve();
    const done = () => {
      pc.removeEventListener("icegatheringstatechange", check);
      cancel(timer);
      resolve();
    };
    const check = () => {
      if (pc.iceGatheringState === "complete") done();
    };
    const timer = later(done, gatherMs);
    pc.addEventListener("icegatheringstatechange", check);
  });

  async function connect() {
    if (disposed) return;
    let token;
    try {
      token = grant.token ? await grant.token(path, "read") : undefined;
    } catch (error) {
      onError?.(error);
      schedule();
      return;
    }
    if (disposed) return;
    const relay = typeof iceTransportPolicy === "function" ? iceTransportPolicy() : iceTransportPolicy;
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    let pc, media;
    try {
      pc = new Peer(relay ? { iceServers: grant.iceServers, iceTransportPolicy: relay }
        : { iceServers: grant.iceServers });
      peer = pc;
      media = new Stream();
      pc.addTransceiver("video", { direction: "recvonly" });
      pc.addTransceiver("audio", { direction: "recvonly" });
    } catch (error) {
      hangUp();
      onError?.(new Error(`LittleA: this host cannot open a connection for "${path}": ${error?.message ?? error}`, { cause: error }));
      return;
    }
    pc.ontrack = ({ track }) => {
      if (peer !== pc) return;
      media.addTrack(track);
      track.addEventListener("unmute", () => {
        if (peer !== pc) return;
        attempt = 0;
        // Sound alone is no picture.
        if (track.kind !== "video") return;
        lookIn(null);
        saw("picture");
      });
      track.addEventListener("mute", () => {
        if (peer === pc && track.kind === "video") lookIn(saw("quiet"));
      });
      track.addEventListener("ended", () => {
        if (peer === pc) end();
      });
      if (media.getTracks().length === 1) onStream?.(media);
    };
    pc.onconnectionstatechange = () => {
      if (peer === pc && (pc.connectionState === "failed" || pc.connectionState === "closed")) end();
    };
    try {
      await pc.setLocalDescription(await pc.createOffer());
      await gathered(pc);
      if (peer !== pc) return;
      const res = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/sdp", ...headers },
        body: pc.localDescription.sdp,
      });
      const location = res.ok ? res.headers.get("location") : null;
      const opened = location ? { url: new URL(location, endpoint).href, headers } : null;
      // Hung up while the post was out: the server has a session `hangUp` could not name.
      if (peer !== pc) {
        if (opened) endSession(opened);
        return;
      }
      if (res.status === 401 || res.status === 403) {
        hangUp();
        onError?.(new Error(`LittleA: the media server refused "${path}" (${res.status}).`));
        return;
      }
      if (!res.ok) {
        hangUp();
        schedule();
        return;
      }
      session = opened;
      await pc.setRemoteDescription({ type: "answer", sdp: await res.text() });
    } catch {
      if (peer !== pc) return;
      hangUp();
      schedule();
    }
  }

  saw("opened");
  connect();
  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      cancel(retry);
      retry = null;
      hangUp();
    },
  };
}
