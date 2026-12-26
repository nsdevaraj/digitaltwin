// Reading a room's cameras from a relay instead of from each other (ADR-058,
// beyond the lobby's eight seats).
//
// One mesh connection per player is eight seats of work: a player with thirty
// others sends thirty uploads and decodes thirty streams, and the lobby's
// signalling budget was not drawn that wide. Past the mesh ceiling the room
// changes shape, not vocabulary — `<mx:Video peer="N">` still shows player N —
// because what crosses the network is one publisher and a list of readers:
//
//   * this player publishes once, to the path the room and its seat name;
//   * it reads as many other players as the room's fan-out budget pays for, in
//     the order the scene cares about;
//   * the publisher's own bitrate follows what its line is actually carrying, so
//     a crowded room degrades once for everyone rather than per reader; and
//   * a player the budget cannot cover is waited for, not failed over.
//
// The media server is the relay, so a room of sixty costs one upload per player
// and a download per read, and nothing fans out with the room's width. Every
// read rides the same grant and token rule as a `stream=` clip: a host that was
// granted no server, or a different one than the room names, carries no media and
// says so once.

import { pickReads, relayPath } from "./media-policy.js";
import { whipUrl, watchLiveStream } from "./live-stream.js";
import { createWhipPublisher, simulcastEncodings } from "./live-publish.js";
import { watchBandwidth } from "./bandwidth.js";

/** How long a closed relay session waits before it is tried again. */
export const RELAY_RETRY_MS = Object.freeze([1_000, 2_000, 5_000]);
/** Publish failures after which a room with a TURN server tries relay only. */
export const RELAY_FALLBACK_AFTER = 2;

/**
 * @param {object} options
 * @param {object} options.client the joined lobby client, for its seat and roster.
 * @param {object} options.plan the room's `mediaPlan`, which names the relay.
 * @param {object | null} options.grant the host's live-server grant (`liveGrant`).
 * @param {(seat: number, stream: MediaStream | null) => void} options.onPeerStream
 * @param {(error: Error) => void} [options.onError]
 * @param {number[] | null} [options.shown] seats the scene shows, best first; `null`
 *   until the host says, which reads the roster in its own order.
 * @param {RTCIceServer[]} [options.iceServers]
 * @param {Function} [options.fetch]
 * @param {typeof RTCPeerConnection} [options.RTCPeerConnection]
 * @param {typeof MediaStream} [options.MediaStream]
 * @param {(callback: () => void, ms: number) => unknown} [options.setTimeout]
 * @param {(handle: unknown) => void} [options.clearTimeout]
 * @param {() => number} [options.now]
 * @param {number[]} [options.retryMs]
 * @param {number} [options.relayFallbackAfter]
 */
export function createRelayFabric({
  client, plan, grant = null, onPeerStream, onError = console.error, shown = null,
  iceServers = [], fetch: fetchImpl = globalThis.fetch, RTCPeerConnection, MediaStream,
  setTimeout: later = globalThis.setTimeout, clearTimeout: cancel = globalThis.clearTimeout,
  now = () => Date.now(), retryMs = RELAY_RETRY_MS, relayFallbackAfter = RELAY_FALLBACK_AFTER,
}) {
  const room = plan.relay?.room;
  const seat = client?.slot ?? -1;
  const paths = room !== undefined && seat >= 0
    ? { mine: relayPath({ room, seat }), of: (other) => relayPath({ room, seat: other }) }
    : null;
  // A relay is a server, and a server is only used by the host that was granted
  // it: the room may name one, but it cannot make one reachable.
  const granted = grant && plan.relay && grant.server === plan.relay.server ? grant : null;
  const readers = new Map();
  const streams = new Set();
  /** What was last seen of each read (`watchLiveStream`'s facts), by seat. */
  const seen = new Map();
  // A publish that keeps failing on a line that will not take a direct route is
  // retried through TURN, once. The flag stays set: a room that needed the relay
  // once is not going to do better without it.
  let relayOnly = false;
  let waiting = [];
  let published = null;
  let publisher = null;
  let pump = null;
  let attempt = 0;
  let generation = 0;
  let retry = null;
  let layerKbps = null;
  let disposed = false;
  const servers = granted?.iceServers?.length ? granted.iceServers : iceServers;
  const canRelay = servers.some((server) => String(server.urls ?? server.url ?? "").includes("turn"));
  const blockers = new Set();
  const report = (error) => {
    if (disposed) return;
    onError(error instanceof Error ? error : new Error(String(error)));
  };
  const sayOnce = (key, message) => {
    if (disposed || blockers.has(key)) return;
    blockers.add(key);
    report(new Error(`LittleA: ${message}`));
  };
  if (!paths) sayOnce("seat", "a relay room needs a joined client and a relay it names.");
  else if (!granted) sayOnce("grant", "the room reads its media from a relay this host was not granted.");

  const stopReader = (other) => {
    const watcher = readers.get(other);
    if (!watcher) return;
    watcher.dispose();
    readers.delete(other);
    seen.delete(other);
    if (streams.delete(other)) onPeerStream?.(other, null);
  };

  const startReader = (other) => {
    if (!granted || !paths || readers.has(other)) return;
    const path = paths.of(other);
    readers.set(other, watchLiveStream({
      grant: { ...granted, iceServers: servers },
      path,
      iceTransportPolicy: () => (relayOnly ? "relay" : undefined),
      fetch: fetchImpl,
      RTCPeerConnection,
      MediaStream,
      setTimeout: later,
      clearTimeout: cancel,
      onStream: (stream) => {
        streams.add(other);
        onPeerStream?.(other, stream);
      },
      onFact: (fact) => {
        seen.set(other, fact);
        // A stream the relay stopped sending is gone from the scene until the
        // watcher's own retry picks the path up again.
        if (fact === "closed" && streams.delete(other)) onPeerStream?.(other, null);
      },
      onError: (error) => report(new Error(`LittleA: relay read of player ${other + 1}: ${error.message}`)),
    }));
  };

  // Whose media the budget covers now, and what that changed. A player who left
  // loses their read and their stream; one the room can now afford gains a read.
  const sync = (snapshot = client.state) => {
    if (disposed || !paths || !granted || !plan.subscribes) return;
    const roster = (snapshot?.members ?? []).map((member, at) => (member && at !== seat ? at : null))
      .filter((at) => at !== null);
    // The scene's order is the room's: a seat it asked for first is read first,
    // and one it does not show is not read, however empty that leaves the list.
    // Only a host that never said what is shown gets the roster's own order.
    const list = shown === null ? roster : shown.filter((other) => roster.includes(other));
    const picks = pickReads({ wanted: list, fanout: plan.fanout, rank: (other) => list.indexOf(other) });
    waiting = [...picks.waiting];
    for (const other of [...readers.keys()]) if (!picks.reads.includes(other)) stopReader(other);
    for (const other of picks.reads) startReader(other);
  };

  const stopPublish = () => {
    generation += 1;
    pump?.stop();
    pump = null;
    publisher?.dispose();
    publisher = null;
    // A layer belongs to the connection it was measured on. The next one sends
    // every layer until its own watcher says otherwise: held down from its first
    // packet it would never estimate the room to climb back.
    layerKbps = null;
  };

  const failPublish = (error, generationAtStart) => {
    if (disposed || generationAtStart !== generation) return;
    stopPublish();
    if (!published) return;
    report(new Error(`LittleA: relay publish to ${paths.mine}: ${error?.message ?? error}`));
    if (!relayOnly && attempt + 1 >= relayFallbackAfter && canRelay) relayOnly = true;
    const delay = retryMs[Math.min(attempt, retryMs.length - 1)];
    attempt += 1;
    cancel(retry);
    retry = later(() => {
      retry = null;
      void openPublish();
    }, delay);
  };

  const openPublish = async () => {
    const generationAtStart = generation;
    const stream = published;
    if (!granted || !paths || !stream || disposed) return;
    const alive = () => !disposed && generation === generationAtStart && published === stream;
    let next = null;
    const options = () => ({
      url: whipUrl(granted, paths.mine),
      stream,
      iceServers: servers,
      iceTransportPolicy: relayOnly ? "relay" : undefined,
      // The room's layers go up as simulcast, so the relay can hand each reader
      // the one that line carries.
      sendEncodings: simulcastEncodings(plan.layers),
      fetch: fetchImpl,
      RTCPeerConnection,
    });
    try {
      // The token is asked for on each attempt, so a publisher that comes back
      // after the server's short-lived grant expires does not carry the old one.
      const token = granted.token ? await granted.token(paths.mine, "publish") : undefined;
      if (!alive()) return;
      next = createWhipPublisher({
        ...options(),
        token,
        onState: (state) => {
          // The server answers before the media has found a route, so only a
          // connected publish is one that worked.
          if (state === "connected" && alive() && publisher === next) attempt = 0;
          if (alive() && publisher === next && (state === "failed" || state === "closed")) {
            failPublish(new Error(`the relay closed the publish (${state}).`), generationAtStart);
          }
        },
      });
      publisher = next;
      await next.start();
      if (!alive()) return;
      pump = watchBandwidth({
        // One decision for the whole room: the layer the relay hands out is the
        // one this player can afford to send, so it moves the encoder's ceiling.
        getStats: () => next.stats(),
        layers: plan.layers,
        onLayer: ({ kbps }) => {
          layerKbps = kbps;
          void next.setMaxBitrate(kbps).catch(() => {});
        },
        setTimeout: later,
        clearTimeout: cancel,
        now,
      });
    } catch (error) {
      failPublish(error, generationAtStart);
    }
  };

  const unsubscribe = granted && paths ? client.subscribe(sync) : null;
  sync();

  return {
    publish(stream) {
      published = stream ?? null;
      attempt = 0;
      if (!granted || !paths) return;
      cancel(retry);
      retry = null;
      stopPublish();
      if (published) void openPublish();
    },
    unpublish() {
      published = null;
      attempt = 0;
      cancel(retry);
      retry = null;
      stopPublish();
    },
    /** The scene's interest changed: whose media is worth a read now. */
    show(seats) {
      shown = [...new Set(seats)];
      sync();
    },
    get peers() {
      return [...readers.keys()];
    },
    /** What was last seen of each read, by seat. */
    get states() {
      return new Map([...readers.keys()].map((other) => [other, seen.get(other)]));
    },
    metrics() {
      return {
        publishing: Boolean(publisher),
        path: paths?.mine ?? null,
        reads: [...readers.keys()],
        waiting,
        layerKbps,
        fanout: plan.fanout,
        viaRelay: relayOnly,
        refused: [...blockers],
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribe?.();
      cancel(retry);
      retry = null;
      stopPublish();
      for (const other of [...readers.keys()]) stopReader(other);
      streams.clear();
    },
  };
}
