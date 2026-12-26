/**
 * A WHIP (WebRTC-HTTP Ingestion Protocol) publisher (ADR-058): sends a local
 * MediaStream's tracks to the granted media server's WHIP endpoint for one
 * stream path, with a publish token, and ends the server's session when it is
 * disposed. The stream stays the caller's: disposing the publisher stops
 * sending it, not capturing it.
 *
 * `sendEncodings` asks for simulcast: several qualities of one video track on
 * one line, so a relay with more than one reader can hand each of them a layer
 * its line carries. A browser without the option negotiates a single encoding
 * and says nothing, which is the same call as before it existed.
 *
 * `iceTransportPolicy: "relay"` sends only through TURN, which is what a line
 * that will not take a direct route falls back to. `onState` hears the
 * connection's states, so a caller can publish again after one dies.
 */
const PRIORITY = ["high", "medium", "low"];

export function simulcastEncodings(layers) {
  if (!Array.isArray(layers) || layers.length < 2) return null;
  return layers.slice(0, PRIORITY.length).map((kbps, at) => ({
    rid: ["f", "h", "q"][at], active: true, maxBitrate: kbps * 1_000, priority: PRIORITY[at],
  }));
}

export function createWhipPublisher({
  url,
  stream,
  token,
  iceServers = [],
  iceTransportPolicy = undefined,
  sendEncodings = null,
  onState = null,
  fetch: fetchImpl = globalThis.fetch?.bind(globalThis),
  RTCPeerConnection: Peer = globalThis.RTCPeerConnection,
}) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  let peer = null;
  let session = null;
  let disposed = false;
  const endSession = (address) => {
    fetchImpl(address, { method: "DELETE", headers, keepalive: true }).catch(() => {});
  };

  return {
    /** Resolves once the server has answered, or once a `dispose` overtook the handshake. */
    async start() {
      if (disposed) throw new Error("LittleA: WHIP publisher already disposed.");
      peer = new Peer(iceTransportPolicy ? { iceServers, iceTransportPolicy } : { iceServers });
      peer.onconnectionstatechange = () => {
        if (peer) onState?.(peer.connectionState);
      };
      for (const track of stream.getTracks()) {
        const encodings = sendEncodings?.length && track.kind === "video" ? sendEncodings : null;
        if (!encodings) {
          peer.addTrack(track, stream);
          continue;
        }
        try {
          peer.addTransceiver(track, { direction: "sendonly", sendEncodings: encodings });
        } catch {
          // A peer connection that will not take the layers sends the track as
          // it always has: one picture, every reader of it on the same line.
          peer.addTrack(track, stream);
        }
      }
      const offer = await peer.createOffer();
      if (disposed) return;
      await peer.setLocalDescription(offer);
      if (disposed) return;
      const response = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/sdp", ...headers },
        body: offer.sdp,
      });
      if (!response.ok) throw new Error(`LittleA: WHIP handshake failed (${response.status}).`);
      const location = response.headers?.get?.("location");
      const opened = location ? new URL(location, url).href : null;
      // Disposed while the post was out: the server has a session `dispose` could not name.
      if (disposed) {
        if (opened) endSession(opened);
        return;
      }
      session = opened;
      const sdp = await response.text();
      if (!disposed) await peer.setRemoteDescription({ type: "answer", sdp });
    },

    /** The connection's own measurements, for `bandwidth.js` to decide from. */
    stats() {
      return peer?.getStats?.();
    },

    /**
     * Hold the video this side sends to `kbps`, trading resolution for the
     * packets a crowded line cannot carry. A simulcast layer that asked for less
     * keeps its own ceiling: a cut never makes the smallest picture a bigger one. Silent about a connection that has no
     * sender to tell, which is a publisher that stopped.
     */
    async setMaxBitrate(kbps) {
      if (!peer || !Number.isFinite(kbps) || kbps <= 0) return;
      for (const transceiver of peer.getTransceivers?.() ?? []) {
        const sender = transceiver.sender;
        if (sender?.track?.kind !== "video" || typeof sender.setParameters !== "function") continue;
        const parameters = sender.getParameters?.() ?? {};
        const encodings = parameters.encodings?.length ? parameters.encodings : [{}];
        await sender.setParameters({
          ...parameters,
          degradationPreference: "maintain-framerate",
          encodings: encodings.map((encoding, at) => ({
            ...encoding, maxBitrate: Math.min(sendEncodings?.[at]?.maxBitrate ?? Infinity, kbps * 1_000),
          })),
        });
      }
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      if (peer) peer.onconnectionstatechange = null;
      peer?.close();
      peer = null;
      if (session) {
        endSession(session);
        session = null;
      }
    },
  };
}
