// The other players' cameras for one browser host (ADR-058 phase 5).
//
// A page that joined a lobby room hands its client to its host (`peers:
// { lobby, iceServers, live }`). A scene's `<mx:Video peer="N">` then shows
// player N, the lobby's slot N - 1, over the transport the room's media plan
// names (media-fabric.js): a small room talks directly through a WebRTC mesh
// (peer-mesh.js), a wide one publishes once to the room's relay and reads back
// as many players as its budget pays for. Either way the scene says the same
// thing, and a `<mx:Broadcast to="peers">` sends this player's camera to every
// other player (live-broadcasts.js). A player's own number shows their own
// broadcast, never heard. Another player's sound plays as a stream's does: the
// host unmutes it while a clip showing them is unmuted.
//
// Which seats have a clip on screen decides where the read budget goes, so a
// scene that shows two players of sixty pays for two reads.
//
// One copy for every browser host: the media host (media.js) and la-embed.

import { createMediaFabric } from "./media-fabric.js";

/** The live key a `<mx:Video peer="N">` clip shows: player N is lobby slot N - 1. */
export const peerKey = (slot) => `peer:${slot + 1}`;

/** The lobby slot a live key names, or `null` for a device or a stream path. */
export function peerSlot(key) {
  const match = /^peer:([1-9]\d*)$/.exec(typeof key === "string" ? key : "");
  return match ? Number(match[1]) - 1 : null;
}

/**
 * The seats a scene's `<mx:Video peer="N">` nodes fill, for `show`. The engine
 * names players from one and this module counts seats from zero, so the two never
 * meet anywhere else.
 * @param {number[]} players the player numbers a scene shows, as `peerSlots` gives them
 */
export const peerSeats = (players) => (players ?? []).map((n) => n - 1);

/**
 * @param {object} options
 * @param {{ lobby: object, iceServers?: RTCIceServer[], live?: object | null }} options.peers
 *   the page's lobby client, joined to a room (or about to be), the ICE servers
 *   that reach the other players, and the host's live-server grant, which is what
 *   a room past the mesh ceiling publishes and reads through.
 * @param {() => HTMLVideoElement} options.createVideo a muted, inline video element.
 * @param {() => { RTCPeerConnection: unknown, MediaStream: unknown, setTimeout?: Function, fetch?: typeof fetch }} options.pageRtc
 *   the page's own WebRTC, and the `fetch` its relay posts go through.
 * @param {(error: Error) => void} options.report
 * @param {() => void} [options.onChange] a player's media arrived or went.
 */
export function createLivePeers({ peers, createVideo, pageRtc, report, onChange = () => {} }) {
  const { lobby, iceServers = [], live = null } = peers ?? {};
  // The other players' media, by live key.
  const remote = new Map();
  // This player's own broadcast, shown by their own number.
  let local = null;
  let disposed = false;

  const attach = (stream) => {
    const video = createVideo();
    video.srcObject = stream;
    video.play?.().catch(() => {});
    return video;
  };
  const release = (entry) => {
    entry.video.pause?.();
    entry.video.srcObject = null;
    entry.video.remove?.();
  };

  const { RTCPeerConnection, MediaStream, setTimeout, fetch } = pageRtc();
  const fabric = createMediaFabric({
    client: lobby,
    grant: live,
    iceServers,
    // Nobody, until a clip or the host asks: the roster is no guess at the stage.
    shown: [],
    RTCPeerConnection,
    MediaStream,
    ...(fetch ? { fetch } : {}),
    ...(setTimeout ? { setTimeout } : {}),
    onError: report,
    onPeerStream: (slot, stream) => {
      if (disposed) return;
      const key = peerKey(slot);
      const entry = remote.get(key);
      if (entry && entry.stream !== stream) {
        release(entry);
        remote.delete(key);
      }
      if (stream) {
        const kept = remote.get(key);
        if (kept) {
          // The same stream with a track more: the element picks it up afresh.
          kept.video.srcObject = null;
          kept.video.srcObject = stream;
          kept.video.play?.().catch(() => {});
        } else {
          remote.set(key, { video: attach(stream), stream, audible: false });
        }
      }
      onChange();
    },
  });

  // Which seats the scene has a clip for, which is where a relay spends its read
  // budget. The host owns this list: it says the whole stage through `show`, so a
  // clip that left gives its read back. Until it says any, a clip asking for a
  // player claims that seat for itself.
  let shown = [];
  let told = false;
  const claim = (seat) => {
    if (told || shown.includes(seat)) return;
    shown = [...shown, seat].sort((a, b) => a - b);
    fabric.show(shown);
  };
  const tell = (seats) => {
    told = true;
    const next = [...new Set(seats)].sort((a, b) => a - b);
    if (next.length === shown.length && next.every((seat, at) => seat === shown[at])) return;
    shown = next;
    fabric.show(shown);
  };

  return {
    /** The media a `peer:N` clip shows, or `null` while that player sends none. */
    entry(key) {
      if (local && lobby.slot >= 0 && key === peerKey(lobby.slot)) return local;
      const seat = peerSlot(key);
      if (seat !== null) claim(seat);
      return remote.get(key) ?? null;
    },
    /** The seats a `peer:N` clip shows right now, which frees the reads of any that left. */
    show(seats) {
      if (!disposed) tell(seats ?? []);
    },
    /** The other players' media, by live key: the ones with sound to play. */
    remote() {
      return remote.entries();
    },
    /** Send `stream` to every player in the room, and show it by this player's number. */
    publish(stream) {
      if (disposed) return;
      if (local) release(local);
      local = { video: attach(stream), stream };
      fabric.publish(stream);
    },
    /** Stop sending. */
    unpublish() {
      if (disposed) return;
      fabric.unpublish();
      if (local) release(local);
      local = null;
    },
    /** What this player sends and reads, and over which transport. */
    metrics() {
      return fabric.metrics();
    },
    /** Each connection's state, by lobby slot. */
    get states() {
      return fabric.states;
    },
    /** Close every connection. */
    dispose() {
      if (disposed) return;
      disposed = true;
      fabric.dispose();
      for (const entry of remote.values()) release(entry);
      remote.clear();
      if (local) release(local);
      local = null;
    },
  };
}
