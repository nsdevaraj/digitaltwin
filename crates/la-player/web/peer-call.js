// One WebRTC connection to one other player in the lobby (ADR-058 phase 5).
//
// Either side may offer at any time, since each one publishes when its own
// scene starts a broadcast to peers, so the connection uses the "perfect
// negotiation" pattern: when both offer at once, the polite side (the mesh
// makes the higher lobby slot polite) rolls its own offer back and answers,
// while the impolite side ignores the colliding offer and waits for that
// answer. ICE candidates that arrive before the remote description are held
// until it is set, and every message is handled in the order it came.
//
// The connection sends on one audio and one video transceiver for its whole
// life: stopping replaces the track with nothing and stops sending, and
// starting again puts a track back, so repeated starts never add m-lines.
// The signalling transport is the caller's (`send`, the lobby in the mesh).

/** The most candidates held for a remote description that has not come yet. */
export const MAX_HELD_CANDIDATES = 64;

/**
 * @param {object} options
 * @param {boolean} options.polite whether this side yields when both offer at once
 * @param {(payload: object) => void} options.send queue a signal to the other player:
 *   `{ type: "description", description: { type, sdp } }` or `{ type: "ice", candidates: [...] }`
 * @param {(stream: MediaStream) => void} options.onStream the other player's media,
 *   one stream for the connection's life, given again whenever a track arrives
 * @param {RTCIceServer[]} [options.iceServers]
 * @param {(error: Error) => void} [options.onError]
 * @param {typeof RTCPeerConnection} [options.RTCPeerConnection]
 * @param {typeof MediaStream} [options.MediaStream]
 */
export function createPeerConnection({
  polite, send, onStream, iceServers = [], onError = () => {},
  RTCPeerConnection = globalThis.RTCPeerConnection, MediaStream = globalThis.MediaStream,
}) {
  const pc = new RTCPeerConnection({ iceServers });
  const remote = new MediaStream();
  // The transceivers this side has sent on, by kind.
  const sending = new Map();
  const held = [];
  let makingOffer = false;
  let ignoreOffer = false;
  let settingRemoteAnswer = false;
  let disposed = false;
  // Messages are handled one at a time, in arrival order.
  let turn = Promise.resolve();

  const fail = (error) => {
    if (!disposed) onError(error instanceof Error ? error : new Error(String(error)));
  };
  const describe = () => {
    const { type, sdp } = pc.localDescription;
    send({ type: "description", description: { type, sdp } });
  };
  const addCandidate = async (candidate) => {
    try {
      await pc.addIceCandidate(candidate);
    } catch (error) {
      // A candidate for an offer this side ignored is expected to fail.
      if (!ignoreOffer) fail(error);
    }
  };

  pc.onnegotiationneeded = async () => {
    try {
      makingOffer = true;
      await pc.setLocalDescription();
      if (!disposed) describe();
    } catch (error) {
      fail(error);
    } finally {
      makingOffer = false;
    }
  };
  pc.onicecandidate = ({ candidate }) => {
    if (disposed || !candidate) return;
    send({ type: "ice", candidates: [typeof candidate.toJSON === "function" ? candidate.toJSON() : candidate] });
  };
  pc.ontrack = ({ track }) => {
    if (disposed) return;
    // A restarted track of the same kind replaces the old one.
    for (const old of remote.getTracks()) if (old.kind === track.kind && old !== track) remote.removeTrack(old);
    if (!remote.getTracks().includes(track)) remote.addTrack(track);
    onStream(remote);
  };

  const handle = async (payload) => {
    if (disposed) return;
    if (payload.type === "description") {
      const { description } = payload;
      const readyForOffer = !makingOffer && (pc.signalingState === "stable" || settingRemoteAnswer);
      const collision = description.type === "offer" && !readyForOffer;
      ignoreOffer = !polite && collision;
      if (ignoreOffer) return;
      settingRemoteAnswer = description.type === "answer";
      try {
        // A polite side with an offer out rolls it back implicitly here.
        await pc.setRemoteDescription(description);
      } finally {
        settingRemoteAnswer = false;
      }
      if (disposed) return;
      if (description.type === "offer") {
        await pc.setLocalDescription();
        if (disposed) return;
        describe();
      }
      while (held.length && !disposed) await addCandidate(held.shift());
    } else if (payload.type === "ice") {
      for (const candidate of payload.candidates) {
        if (pc.remoteDescription) await addCandidate(candidate);
        else if (!ignoreOffer && held.length < MAX_HELD_CANDIDATES) held.push(candidate);
      }
    }
  };

  return {
    /** Handle one signal from the other player, after every earlier one. */
    receive(payload) {
      turn = turn.then(() => handle(payload)).catch(fail);
      return turn;
    },
    /**
     * Send `stream`'s tracks to the other player, or stop sending with `null`.
     * Either renegotiates, through `send`.
     */
    async publish(stream) {
      if (disposed) return;
      const tracks = stream?.getTracks() ?? [];
      try {
        for (const kind of ["audio", "video"]) {
          const track = tracks.find((candidate) => candidate.kind === kind) ?? null;
          const transceiver = sending.get(kind);
          if (transceiver) {
            if (track) {
              await transceiver.sender.replaceTrack(track);
              transceiver.sender.setStreams?.(stream);
              transceiver.direction = "sendrecv";
            } else if (transceiver.direction !== "recvonly") {
              await transceiver.sender.replaceTrack(null);
              transceiver.direction = "recvonly";
            }
          } else if (track) {
            const sender = pc.addTrack(track, stream);
            sending.set(kind, pc.getTransceivers().find((candidate) => candidate.sender === sender));
          }
        }
      } catch (error) {
        fail(error);
      }
    },
    /** The connection's state: "new", "connecting", "connected", "disconnected", "failed" or "closed". */
    get state() {
      return pc.connectionState;
    },
    /** Close the connection; nothing more is sent or heard. */
    dispose() {
      if (disposed) return;
      disposed = true;
      held.length = 0;
      pc.onnegotiationneeded = pc.onicecandidate = pc.ontrack = null;
      pc.close();
      for (const track of remote.getTracks()) remote.removeTrack(track);
    },
  };
}
