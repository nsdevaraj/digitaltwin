// The seam between a scene's peer media and the transport that carries it
// (ADR-058, beyond the lobby's eight seats).
//
// A host asks for one fabric and gets the transport the room's policy names,
// behind the shape `peer-mesh.js` already had: `publish`, `unpublish`, `peers`,
// `states`, `dispose`. `<mx:Video peer="N">` and `<mx:Broadcast to="peers">` say
// nothing about how a camera crosses the network, so a room of eight keeps
// talking directly and a room of sixty reads it from a relay, with no scene
// change and no second vocabulary for the host to choose between.
//
// The plan comes from the lobby client when the room delivered one, so every
// player of a room derives the same transport and the same ceilings from the
// same message. A room with no plan is the lobby's default: eight seats, direct.

import { LOBBY_LIMITS } from "./lobby-protocol.js";
import { DEFAULT_MEDIA_POLICY, mediaPlan } from "./media-policy.js";
import { createPeerMesh } from "./peer-mesh.js";
import { createRelayFabric } from "./relay-fabric.js";

/** The room's plan: what the lobby said, or the eight-seat mesh it always meant. */
export function planFor(client, policy) {
  if (client?.plan) return client.plan;
  return mediaPlan({
    capacity: client?.capacity ?? LOBBY_LIMITS.players,
    policy: policy ?? DEFAULT_MEDIA_POLICY,
  });
}

/**
 * @param {object} options
 * @param {object} options.client the lobby client (`createLobbyClient`), joined to
 *   its room or about to be: until it is, nothing is sent or read.
 * @param {(seat: number, stream: MediaStream | null) => void} options.onPeerStream
 * @param {(error: Error) => void} [options.onError]
 * @param {object | null} [options.grant] the host's live-server grant, which is
 *   what signs a relay's publish and read: a room that names a server the host
 *   was not granted carries no media.
 * @param {object} [options.policy] a `mediaPolicy`, for a client whose lobby
 *   delivered none.
 * @param {number[] | null} [options.shown] the seats the scene shows right now;
 *   `null` until the host says.
 * @param {RTCIceServer[]} [options.iceServers]
 * @param {Function} [options.fetch]
 * @param {typeof RTCPeerConnection} [options.RTCPeerConnection]
 * @param {typeof MediaStream} [options.MediaStream]
 * @param {(callback: () => void, ms: number) => unknown} [options.setTimeout]
 * @param {(handle: unknown) => void} [options.clearTimeout]
 * @param {() => number} [options.now]
 * @param {object} [options.mesh] the `createPeerMesh` overrides under test
 * @param {object} [options.relay] the `createRelayFabric` overrides under test
 */
export function createMediaFabric({
  client, onPeerStream, onError = console.error, grant = null, policy, shown = null,
  iceServers = [], fetch: fetchImpl = globalThis.fetch, RTCPeerConnection, MediaStream,
  setTimeout: later = globalThis.setTimeout, clearTimeout: cancel = globalThis.clearTimeout,
  now = () => Date.now(), mesh = {}, relay = {},
} = {}) {
  let plan = null;
  let transport = null;
  let disposed = false;
  let unsubscribe = null;
  // What the scene asked for before there was a room to carry it.
  let published = null;
  const build = () => {
    const of = planFor(client, policy);
    const base = { client, onPeerStream, onError, iceServers, RTCPeerConnection, MediaStream, setTimeout: later };
    // Whose media the room reads is the plan's business: the mesh holds every
    // direct connection its ceiling allows, and a relay trims to its fan-out
    // budget (relay-fabric.js picks per roster change).
    transport = of.transport === "mesh"
      ? createPeerMesh({ ...base, meshLimit: of.meshLimit, ...mesh })
      : createRelayFabric({
        ...base, plan: of, grant, shown,
        fetch: fetchImpl, setTimeout: later, clearTimeout: cancel, now, ...relay,
      });
    plan = of;
    if (published) transport.publish(published);
    published = null;
  };
  // A client that has not joined knows neither its room's plan nor its seat, so
  // the transport waits for the first state: the lobby sets both before it.
  if (client?.slot < 0 && typeof client.subscribe === "function") {
    unsubscribe = client.subscribe(() => {
      if (disposed || transport || client.slot < 0) return;
      unsubscribe?.();
      unsubscribe = null;
      try {
        build();
      } catch (error) {
        // Thrown from here it would end the lobby connection (`acceptState`).
        onError?.(error);
      }
    });
  } else build();

  return Object.freeze({
    /** "mesh" or "relay", as the room's policy and width decided; `null` until the client has joined it. */
    get transport() {
      return plan?.transport ?? null;
    },
    /** The plan that decided it, `null` until then. */
    get plan() {
      return plan;
    },
    publish(stream) {
      if (disposed) return;
      if (transport) transport.publish(stream);
      else published = stream;
    },
    unpublish() {
      if (disposed) return;
      published = null;
      transport?.unpublish();
    },
    /** The scene's interest changed: whose media is worth a session now. */
    show(seats) {
      shown = [...new Set(seats)];
      transport?.show?.(shown);
    },
    get peers() {
      return transport?.peers ?? [];
    },
    get states() {
      return transport?.states ?? new Map();
    },
    /** What this player is sending and reading, for the host's instrumentation. */
    metrics() {
      const name = plan?.transport ?? null;
      return disposed || !transport ? { transport: name, publishing: false, reads: [] }
        : { transport: name, ...transport.metrics?.() };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribe?.();
      unsubscribe = null;
      published = null;
      transport?.dispose();
    },
  });
}
