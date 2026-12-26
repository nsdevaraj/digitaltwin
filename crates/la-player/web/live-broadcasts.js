// A scene's broadcasts (`<mx:Broadcast>`, ADR-058) for one browser host: a
// broadcast publishes only once the scene asks for it (`<mx:StartBroadcast>`)
// and stops when it says so (`<mx:StopBroadcast>`), through the host's
// live-server grant with a publish token for its path, and the outcome goes
// back to the scene (`reportBroadcastLive`, `reportBroadcastStopped`,
// `reportBroadcastRefused`, which fire `broadcast:live|stopped|refused`).
//
// A broadcast to peers (`to="peers"`) goes to the other players in the room
// the page joined (live-peers.js) instead of a server, so it needs no grant.
// It names no stream, and the validator gives every other broadcast one, so
// its outcome is reported on the empty path, which only broadcasts to peers
// match; one broadcast to peers is live at a time.
//
// One copy for every browser host: the media host (`media.js`, which
// `lax-session` and the React runtime use) and `la-embed`.

import { whipUrl } from "./live-stream.js";
import { createWhipPublisher } from "./live-publish.js";

/**
 * @param {object} options
 * @param {object} options.player the Player: `broadcasts()` and the
 *   `reportBroadcast*` calls.
 * @param {object | null} options.grant the host's live-server grant
 *   (`liveGrant`), or `null` when it granted none.
 * @param {{ captureStream(fps: number): MediaStream } | null} options.canvas
 *   the scene's canvas, captured for a `source="scene"` broadcast.
 * @param {(constraints: object) => Promise<MediaStream>} options.getUserMedia
 * @param {() => object} options.pageRtc the page's own `fetch` and
 *   `RTCPeerConnection` (and timers) for the WHIP publisher.
 * @param {(error: Error) => void} options.report
 * @param {((microphone: MediaStream | null) => { track: MediaStreamTrack, release(): void } | null) | null} [options.sceneAudio]
 *   the scene's own sound for a `source="scene"` broadcast, mixed with the
 *   microphone when one is named; `null` when the host has none to offer.
 * @param {{ publish(stream: MediaStream): void, unpublish(): void } | null} [options.peers]
 *   the other players in the page's lobby room (`createLivePeers`), or `null`
 *   when the page joined none.
 */
export function createBroadcasts({ player, grant, canvas, getUserMedia, pageRtc, report, sceneAudio = null, peers = null }) {
  // Broadcasts open now, keyed by stream path: the MediaStream sent and the
  // WHIP publisher sending it.
  const broadcasts = new Map();
  let declares = false;
  let disposed = false;

  // How a report names a broadcast: its path, or where it goes.
  const named = (path) => (path ? `"${path}"` : "to peers");

  const close = (entry) => {
    entry.publisher?.dispose();
    entry.publisher = null;
    if (entry.toPeers) peers?.unpublish();
    entry.toPeers = false;
    for (const track of entry.stream?.getTracks() ?? []) track.stop();
    for (const track of entry.microphone?.getTracks() ?? []) track.stop();
    entry.audio?.release();
    entry.stream = null;
    entry.microphone = null;
    entry.audio = null;
    entry.sceneTrack = null;
  };

  // The entry is claimed before anything is awaited and re-checked after every
  // await, so a reload cannot open a second publisher for the same path and a
  // host disposed mid-prompt does not leave a camera on.
  const open = async (broadcast) => {
    const { stream: path = "", source = "camera", camera, microphone, to } = broadcast;
    const toPeers = to === "peers";
    const entry = { stream: null, publisher: null, toPeers: false, live: false };
    broadcasts.set(path, entry);
    const current = () => !disposed && broadcasts.get(path) === entry;
    const refuse = (error) => {
      close(entry);
      if (!current()) return;
      broadcasts.delete(path);
      player.reportBroadcastRefused?.(path, error.message ?? String(error));
      report(new Error(`LittleA: broadcast ${named(path)} refused: ${error.message ?? error}`));
    };
    // The server went away or the network did: nothing is sent any more. One that
    // was on air has stopped, as the native hosts say it (la-live-inputs'
    // broadcasts.rs), and one that never was is refused. Either way the Player
    // stops wanting it, so the camera is not opened again until the scene asks.
    const lost = (state) => {
      if (!current()) return;
      const reason = `its connection to the media server ${state}`;
      if (!entry.live) return refuse(new Error(reason));
      close(entry);
      broadcasts.delete(path);
      player.reportBroadcastStopped?.(path);
      report(new Error(`LittleA: broadcast ${named(path)} stopped: ${reason}.`));
    };
    if (toPeers && !peers) return refuse(new Error("its host joined no lobby"));
    if (!toPeers && !grant) return refuse(new Error("its host granted no live server"));
    try {
      let mediaStream;
      if (source === "scene") {
        if (!canvas?.captureStream) throw new Error("this host cannot capture its canvas");
        // A frame is sent each time the host renders one (`frame()`), not on
        // a timer: the stream moves at the scene's own pace.
        mediaStream = canvas.captureStream(0);
        entry.stream = mediaStream;
        entry.sceneTrack = mediaStream.getVideoTracks?.()[0] ?? null;
        if (microphone) {
          const audio = microphone === "default" ? true : { deviceId: microphone };
          entry.microphone = await getUserMedia({ audio });
          if (!current()) return close(entry);
        }
        // The scene's own sound, mixed with the microphone when one is named;
        // a host with no sound to offer sends the microphone alone.
        entry.audio = sceneAudio?.(entry.microphone) ?? null;
        if (entry.audio) mediaStream.addTrack(entry.audio.track);
        else for (const track of entry.microphone?.getAudioTracks() ?? []) mediaStream.addTrack(track);
      } else {
        const constraints = {};
        if (camera) constraints.video = camera === "default" ? true : { facingMode: camera };
        if (microphone) constraints.audio = microphone === "default" ? true : { deviceId: microphone };
        mediaStream = await getUserMedia(constraints);
      }
      entry.stream = mediaStream;
      if (!current()) return close(entry);
      if (toPeers) {
        entry.toPeers = true;
        peers.publish(mediaStream);
        player.reportBroadcastLive?.(path);
        return;
      }
      const token = grant.token ? await grant.token(path, "publish") : undefined;
      if (!current()) return close(entry);
      const { fetch, RTCPeerConnection } = pageRtc();
      entry.publisher = createWhipPublisher({
        url: whipUrl(grant, path), token, stream: mediaStream, iceServers: grant.iceServers, fetch, RTCPeerConnection,
        onState: (state) => { if (state === "failed" || state === "closed") lost(state); },
      });
      await entry.publisher.start();
      if (!current()) return close(entry);
      entry.live = true;
      player.reportBroadcastLive?.(path);
    } catch (error) {
      refuse(error);
    }
  };

  return {
    /** Whether the loaded scene declares a broadcast, which keeps its host syncing. */
    get declares() {
      return declares;
    },
    /**
     * Publish what the scene wants and stop what it no longer does. A scene
     * can start or stop a broadcast on any frame, so a host calls this at load
     * and on every sync of a scene that declares one.
     */
    reconcile() {
      if (disposed) return;
      const declared = player.broadcasts?.() ?? [];
      declares = declared.length > 0;
      const wanted = new Map();
      for (const broadcast of declared) {
        if (broadcast.wanted) wanted.set(broadcast.stream ?? "", broadcast);
      }
      for (const [path, entry] of [...broadcasts]) {
        if (wanted.has(path)) continue;
        close(entry);
        broadcasts.delete(path);
        player.reportBroadcastStopped?.(path);
      }
      for (const [path, broadcast] of wanted) {
        if (!broadcasts.has(path)) open(broadcast);
      }
    },
    /**
     * The host rendered a frame: every scene broadcast sends it. A canvas
     * captured with `captureStream(0)` sends a frame only when asked.
     */
    frame() {
      for (const entry of broadcasts.values()) entry.sceneTrack?.requestFrame?.();
    },
    /** Stop every broadcast and publish nothing more. */
    dispose() {
      disposed = true;
      for (const entry of broadcasts.values()) close(entry);
      broadcasts.clear();
    },
  };
}
