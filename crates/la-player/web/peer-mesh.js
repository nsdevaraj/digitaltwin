// The WebRTC mesh of one player in a lobby room (ADR-058 phase 5): a
// connection to every other player in the room, opened as they appear in the
// lobby's state (so a player who joins later is connected too) and closed
// when they leave, with every offer, answer and ICE candidate carried by the
// lobby's `signal` message.
//
// The lobby allows a client 30 requests a second and 8 in flight, shared with
// the page's own state patches, and closes a client that goes over. So the
// mesh sends its signals one at a time, at most 20 a second; a batch of ICE
// candidates waiting for the same player goes as one message; and a signal
// the lobby client refuses for its rate or queue limit waits and goes again.
//
// The higher lobby slot is the polite side of each connection (peer-call.js).

import { LOBBY_LIMITS } from "./lobby-protocol.js";
import { createPeerConnection } from "./peer-call.js";

/** The least time between two signals: at most 20 a second, under the lobby's 30. */
export const SIGNAL_SPACING_MS = 50;
/** How long a signal the lobby client refused for its rate or queue limit waits. */
export const SIGNAL_RETRY_MS = 250;
/** The most ICE candidates one signal carries, well inside the lobby's 16 KiB message. */
export const MAX_BATCHED_CANDIDATES = 32;

const validDescription = (description) =>
  description !== null && typeof description === "object"
  && (description.type === "offer" || description.type === "answer")
  && typeof description.sdp === "string";

const validCandidates = (candidates) =>
  Array.isArray(candidates) && candidates.length > 0 && candidates.length <= MAX_BATCHED_CANDIDATES
  && candidates.every((candidate) => candidate !== null && typeof candidate === "object"
    && typeof candidate.candidate === "string");

/**
 * @param {object} options
 * @param {object} options.client a lobby client (`createLobbyClient`) that has
 *   joined, or will join, a room: its `slot`, `state`, `subscribe`, `listen`
 *   and `signal`.
 * @param {(slot: number, stream: MediaStream | null) => void} options.onPeerStream
 *   a player's media as it arrives (their lobby slot, 0-based), and `null` when
 *   they leave.
 * @param {RTCIceServer[]} [options.iceServers]
 * @param {(error: Error) => void} [options.onError]
 * @param {typeof RTCPeerConnection} [options.RTCPeerConnection]
 * @param {typeof MediaStream} [options.MediaStream]
 * @param {(callback: () => void, ms: number) => unknown} [options.setTimeout]
 * @param {number} [options.meshLimit] most direct connections to hold (media-policy.js).
 */
export function createPeerMesh({
  client, onPeerStream, iceServers = [], onError = console.error,
  RTCPeerConnection = globalThis.RTCPeerConnection, MediaStream = globalThis.MediaStream,
  setTimeout: later = globalThis.setTimeout, meshLimit = LOBBY_LIMITS.players - 1,
}) {
  if (!client || typeof client.signal !== "function" || typeof client.listen !== "function"
    || typeof client.subscribe !== "function") {
    throw new Error("LittleA: a peer mesh needs a lobby client.");
  }
  // The other players, by lobby slot: who is in it, and the connection to them.
  const peers = new Map();
  // Signals waiting to go, oldest first.
  const outbox = [];
  let pumping = false;
  let disposed = false;
  let published = null;
  // The host cannot build a connection at all: every seat would fail the same way.
  let unbuildable = false;
  const wait = (ms) => new Promise((done) => later(done, ms));
  const report = (error) => {
    if (!disposed) onError(error instanceof Error ? error : new Error(String(error)));
  };

  // Send the outbox one signal at a time. ICE candidates queued for the same
  // player go together, up to the next message of another kind for them.
  const pump = async () => {
    if (pumping) return;
    pumping = true;
    try {
      while (outbox.length && !disposed) {
        const next = outbox.shift();
        if (next.payload.type === "ice") {
          const candidates = [...next.payload.candidates];
          for (let i = 0; i < outbox.length && candidates.length < MAX_BATCHED_CANDIDATES;) {
            const queued = outbox[i];
            if (queued.to !== next.to) { i++; continue; }
            if (queued.payload.type !== "ice") break;
            const room = MAX_BATCHED_CANDIDATES - candidates.length;
            candidates.push(...queued.payload.candidates.slice(0, room));
            if (queued.payload.candidates.length > room) {
              queued.payload = { type: "ice", candidates: queued.payload.candidates.slice(room) };
              break;
            }
            outbox.splice(i, 1);
          }
          next.payload = { type: "ice", candidates };
        }
        try {
          await client.signal(next.to, next.payload);
        } catch (error) {
          if (error?.code === "RATE_LIMIT" || error?.code === "QUEUE_LIMIT") {
            outbox.unshift(next);
            await wait(SIGNAL_RETRY_MS);
            continue;
          }
          // That player has left; the lobby's state will close the connection.
          if (error?.code === "SIGNAL_TARGET") continue;
          if (error?.code === "DISCONNECTED" || error?.code === "DISPOSED") {
            outbox.length = 0;
            break;
          }
          report(error);
        }
        await wait(SIGNAL_SPACING_MS);
      }
    } finally {
      pumping = false;
    }
  };

  const drop = (slot) => {
    const peer = peers.get(slot);
    if (!peer) return;
    peer.connection.dispose();
    peers.delete(slot);
    for (let i = outbox.length - 1; i >= 0; i--) if (outbox[i].to === slot) outbox.splice(i, 1);
    onPeerStream?.(slot, null);
  };

  const open = (slot) => {
    const connection = createPeerConnection({
      polite: client.slot > slot,
      iceServers,
      RTCPeerConnection,
      MediaStream,
      send: (payload) => {
        if (disposed || peers.get(slot)?.connection !== connection) return;
        outbox.push({ to: slot, payload });
        void pump();
      },
      onStream: (stream) => {
        if (!disposed && peers.get(slot)?.connection === connection) onPeerStream?.(slot, stream);
      },
      onError: (error) => report(new Error(`LittleA: peer ${slot + 1}: ${error.message}`)),
    });
    return connection;
  };

  const connect = (slot, member) => {
    if (unbuildable || peers.size >= meshLimit) return null;
    let connection;
    try {
      connection = open(slot);
    } catch (error) {
      // Thrown into the lobby's own listener it would end the lobby connection.
      unbuildable = true;
      report(new Error(`LittleA: this host cannot open peer connections: ${error?.message ?? error}`, { cause: error }));
      return null;
    }
    const peer = { member, connection };
    peers.set(slot, peer);
    if (published) void connection.publish(published);
    return peer;
  };

  // The lobby's state names who is in each slot: a new player is connected,
  // one who left is dropped, and a slot taken over by someone else is both.
  const sync = (state) => {
    if (disposed || !state || client.slot < 0) return;
    state.members.forEach((member, slot) => {
      if (slot === client.slot) return;
      const peer = peers.get(slot);
      // A connection opened by an early signal learns its member here.
      if (peer && peer.member === undefined && member !== null) peer.member = member;
      else if (peer && peer.member !== member) drop(slot);
      if (member !== null && !peers.has(slot)) connect(slot, member);
    });
  };

  const hear = (from, payload) => {
    if (disposed || client.slot < 0 || from === client.slot || !Number.isInteger(from)
      || from < 0 || from >= (client.capacity ?? LOBBY_LIMITS.players) || payload === null
      || typeof payload !== "object") return;
    const valid = payload.type === "description" ? validDescription(payload.description)
      : payload.type === "ice" ? validCandidates(payload.candidates) : false;
    if (!valid) return;
    // A signal can come before the state that names its sender.
    const peer = peers.get(from) ?? connect(from, client.state?.members?.[from] ?? undefined);
    void peer?.connection.receive(payload);
  };

  const unsubscribe = client.subscribe(sync);
  const unlisten = client.listen(hear);
  sync(client.state);

  return Object.freeze({
    /** Send `stream` to every player, those who join later included; `null` stops. */
    publish(stream) {
      if (disposed) return;
      published = stream ?? null;
      for (const { connection } of peers.values()) void connection.publish(published);
    },
    /** The lobby slots this player has a connection to. */
    get peers() {
      return [...peers.keys()];
    },
    /** Each connection's state, by lobby slot. */
    get states() {
      return new Map([...peers].map(([slot, { connection }]) => [slot, connection.state]));
    },
    /** Stop sending to everyone, the connections and their media staying up. */
    unpublish() {
      if (disposed) return;
      published = null;
      for (const { connection } of peers.values()) void connection.publish(null);
    },
    /** What this player sends and holds connections to, for the host's instrumentation. */
    metrics() {
      return { publishing: Boolean(published), reads: [...peers.keys()], fanout: meshLimit, refused: [] };
    },
    /** Close every connection and hear nothing more. */
    dispose() {
      if (disposed) return;
      for (const slot of [...peers.keys()]) drop(slot);
      disposed = true;
      outbox.length = 0;
      unsubscribe();
      unlisten();
    },
  });
}
