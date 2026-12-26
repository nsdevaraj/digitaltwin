import { liveGrant, watchLiveStream } from "./live-stream.js";
import { createBroadcasts } from "./live-broadcasts.js";
import { createLivePeers, peerSeats } from "./live-peers.js";
import { fetchBounded, isGranted, readBounded } from "./network.js";

/**
 * A shaped cue's gain automation from cue frame `from` on (the `<mx:Cue>`
 * contract in docs/creators/guides/mxml.md#audio): `fade` and `keys` are `[frame,
 * gain]` breakpoints joined by linear ramps, each opening with its value at
 * `from`, and `end` is the frame the cue stops. Validation keeps the fades
 * apart, so one ramp list carries both.
 */
export function cueGainPlan({ duration = Infinity, fadeIn = 0, fadeOut = 0, keys = [] }, from) {
  const fade = [];
  if (fadeIn > 0) fade.push([0, 0], [fadeIn, 1]);
  if (fadeOut > 0) fade.push([duration - fadeOut, 1], [duration, 0]);
  return { fade: rampFrom(fade, from), keys: rampFrom(keys, from), end: duration };
}

function rampFrom(points, from) {
  const next = points.findIndex(([frame]) => frame > from);
  let value = points.length ? points[points.length - 1][1] : 1;
  if (next === 0) value = points[0][1];
  else if (next > 0) {
    const [f0, v0] = points[next - 1], [f1, v1] = points[next];
    value = v0 + (v1 - v0) * ((from - f0) / (f1 - f0));
  }
  return [[from, value], ...points.slice(next < 0 ? points.length : next)];
}

function automateGain(param, points, seconds) {
  const [[frame, value], ...rest] = points;
  param.setValueAtTime(value, seconds(frame));
  for (const [at, gain] of rest) param.linearRampToValueAtTime(gain, seconds(at));
}

/**
 * The most a sound fetched from a URL may weigh: as much as the decoded sounds
 * this host keeps (`AUDIO_CACHE_BYTES`). A packed sound is bounded by its bundle.
 */
export const MAX_AUDIO_URL_BYTES = 64 * 1024 * 1024;

/**
 * Fetch audio bytes from a URL for URL-based audio clips.
 * Returns a Uint8Array suitable for decodeAudioData, or null when the host's
 * `network` grant does not cover the sound's server, as an image `src` is
 * refused. A relative `src` is a request to the page's own server, so it needs
 * the grant too; a `data:` or `blob:` one reaches no server.
 */
async function fetchAudioUrl(src, { grant, base, signal }) {
  if (!src) throw new Error("LittleA: audio clip requires a src or bytes.");
  const label = `LittleA: audio from ${src}:`;
  if (/^(?:data|blob):/i.test(src)) return readBounded(await fetch(src, { signal }), MAX_AUDIO_URL_BYTES, label);
  let url;
  try {
    url = new URL(src, base).href;
    if (!isGranted(grant, url)) return null;
  } catch {
    return null;
  }
  return fetchBounded(url, { grant, signal, label, maxBytes: MAX_AUDIO_URL_BYTES });
}

const AUDIO_CACHE_BYTES = 64 * 1024 * 1024;
// Enough requests to load a scene's soundtrack promptly, but bounded so one
// large bundle cannot monopolize the browser's per-origin connection slots.
const AUDIO_FETCH_CONCURRENCY = 8;

function audioKey(bytes) {
  let hash = 2166136261;
  for (const byte of bytes) hash = Math.imul(hash ^ byte, 16777619);
  return `${bytes.byteLength}:${hash >>> 0}`;
}

function sameBytes(left, right) {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index++) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

/**
 * Route `source` into `output` through a shaped cue's fade and key gain
 * nodes, automated from context time `at` (the plan's first frame) at `rate`
 * cue frames per second, and stop it where the cue ends. Call after
 * `source.start`; returns the added nodes.
 */
export function shapeCueGain(context, source, output, plan, at, rate) {
  const nodes = [context.createGain(), context.createGain()];
  [source, ...nodes, output].reduce((from, to) => from.connect(to));
  const seconds = (frame) => at + (frame - plan.fade[0][0]) / rate;
  automateGain(nodes[0].gain, plan.fade, seconds);
  automateGain(nodes[1].gain, plan.keys, seconds);
  if (Number.isFinite(plan.end)) source.stop(seconds(plan.end));
  return nodes;
}

// The seam of a looping clip, in the numbers of crates/la-audio/src/loop_seam.rs,
// which says why each is what it is. crates/la-audio/tests/fixtures/loop_ends.txt
// holds the two to one another.
const LOOP_SEAM_FADE_SECS = 0.005;
const LOOP_SEAM_MIN_CLIP_SECS = 0.1;
const LOOP_SEAM_SLACK = 1 / 128;
const LOOP_SEAM_STEP_MARGIN = 1.25;

/** Whether one channel's end runs into its start as any sample runs into the next. */
function loopEndsMeet(samples, sampleRate) {
  const frames = samples.length;
  if (frames < 2) return true;
  const window = Math.min(Math.max(Math.ceil(sampleRate / 1000), 1), frames - 1);
  let largest = 0, silent = true;
  const step = (frame) => {
    const size = Math.abs(samples[frame] - samples[frame - 1]);
    if (size > largest) largest = size;
  };
  for (let frame = 1; frame <= window; frame++) step(frame);
  for (let frame = frames - window; frame < frames; frame++) {
    step(frame);
    if (!(Math.abs(samples[frame]) <= LOOP_SEAM_SLACK)) silent = false;
  }
  return silent ||
    Math.abs(samples[0] - samples[frames - 1]) <= largest * LOOP_SEAM_STEP_MARGIN + LOOP_SEAM_SLACK;
}

const loopBuffers = new WeakMap();

/**
 * The buffer to loop for a decoded clip: the clip itself when its ends meet, and
 * otherwise a copy that dips to silence over 5 ms on each side of the seam, as the
 * native mixers dip it. Decided once for a clip, and right at any pitch and offset,
 * because the dip is a place in the clip and not a time in the context.
 */
export function loopBuffer(context, buffer) {
  if (!(buffer.length / buffer.sampleRate >= LOOP_SEAM_MIN_CLIP_SECS)) return buffer;
  const known = loopBuffers.get(buffer);
  if (known) return known;
  const { length, sampleRate, numberOfChannels } = buffer;
  const channels = Array.from({ length: numberOfChannels }, (_, at) => buffer.getChannelData(at));
  let looped = buffer;
  if (!channels.every((samples) => loopEndsMeet(samples, sampleRate))) {
    looped = context.createBuffer(numberOfChannels, length, sampleRate);
    const fade = LOOP_SEAM_FADE_SECS * sampleRate;
    channels.forEach((samples, at) => {
      const dipped = looped.getChannelData(at);
      dipped.set(samples);
      for (let frame = 0; frame < fade; frame++) dipped[frame] *= Math.sin(frame / fade * Math.PI / 2);
      for (let frame = Math.ceil(length - fade); frame < length; frame++) {
        dipped[frame] *= Math.cos((frame - (length - fade)) / fade * Math.PI / 2);
      }
    });
  }
  loopBuffers.set(buffer, looped);
  return looped;
}

/** Interactive voices one scene may sound at once; a new one replaces the oldest. */
export const MAX_INTERACTIVE_VOICES = 64;

/** Refuse a `playEx` or `update` request the sound contract does not allow. */
export function validateSoundRequest(request) {
  if (typeof request.sound !== "string" || !request.sound ||
      new TextEncoder().encode(request.sound).length > 1024 ||
      (request.action === "playEx" && typeof request.loop !== "boolean")) {
    throw new Error("LittleA: invalid sound name/loop.");
  }
  const { gain, pitch, pan, fade } = request;
  if (!Number.isFinite(gain) || gain < 0 ||
      !Number.isFinite(pitch) || pitch < 0.0625 || pitch > 16 ||
      !Number.isFinite(pan) || pan < -1 || pan > 1 ||
      !Number.isFinite(fade) || fade < 0 || fade > 3600) {
    throw new Error("LittleA: invalid sound gain/pitch/pan/fade.");
  }
}

function voiceGainAt(voice, now) {
  const ramp = voice.ramp;
  if (!ramp || now >= ramp.end) return voice.authoredGain;
  return ramp.from + (voice.authoredGain - ramp.from) * Math.max(0, (now - ramp.start) / (ramp.end - ramp.start));
}

function setParam(param, value, time) {
  param.value = value;
  param.setValueAtTime(value, time);
}

// The √2-scaled constant-power pan law of docs/creators/guides/mxml.md#pan:
// centre is exactly (1, 1) and the hard extremes are exact, which media.test.mjs
// pins. It holds this and la-audio/tests/pan_law.rs holds the native counterpart,
// `la_audio::stereo_gains`, to one table: la-audio/tests/fixtures/pan_law.txt.
function stereoGains(pan) {
  if (pan === 0 || Number.isNaN(pan)) return [1, 1];
  const p = Math.min(1, Math.max(-1, pan));
  if (p <= -1) return [Math.SQRT2, 0];
  if (p >= 1) return [0, Math.SQRT2];
  const angle = (p + 1) * 0.25 * Math.PI;
  return [Math.cos(angle) * Math.SQRT2, Math.sin(angle) * Math.SQRT2];
}

/** Send `voice` through a stereo balance at `pan`, by the law above. */
export function panVoice(context, voice, output, pan, muted = false) {
  addBalance(context, voice, output, muted);
  const now = context.currentTime;
  const [left, right] = stereoGains(pan);
  setParam(voice.left.gain, left, now);
  setParam(voice.right.gain, right, now);
}

function addBalance(context, voice, output, muted) {
  if (voice.left) return;
  const split = context.createChannelSplitter(2);
  const merge = context.createChannelMerger(2);
  const left = context.createGain(), right = context.createGain(), mute = context.createGain();
  voice.gain.disconnect();
  voice.gain.channelCount = 2;
  voice.gain.channelCountMode = "explicit";
  voice.gain.channelInterpretation = "speakers";
  voice.gain.connect(split);
  split.connect(left, 0);
  split.connect(right, 1);
  left.connect(merge, 0, 0);
  right.connect(merge, 0, 1);
  merge.connect(mute).connect(output);
  mute.gain.value = muted ? 0 : 1;
  voice.left = left;
  voice.right = right;
  voice.mute = mute;
  voice.extra = [split, merge, left, right, mute];
  voice.gain.gain.value = voice.authoredGain;
}

/**
 * Give an interactive voice a `playEx` or `update` request's gain, pitch, pan
 * and fade: pitch and pan now, gain along a ramp from what it is now (from
 * silence for a voice that is starting). `voice` is `{ source, gain,
 * authoredGain }`, its gain node already connected to `output`. The first
 * controls route it through a stereo balance, whose nodes it lists in
 * `voice.extra` for its owner to disconnect.
 */
export function controlVoice(context, voice, output, { action, gain, pitch, pan, fade }, muted = false) {
  panVoice(context, voice, output, pan, muted);
  if (action === "playEx") voice.authoredGain = fade > 0 ? 0 : gain;
  const now = context.currentTime;
  const from = voiceGainAt(voice, now);
  voice.gain.gain.cancelScheduledValues(now);
  setParam(voice.gain.gain, fade > 0 ? from : gain, now);
  if (fade > 0) voice.gain.gain.linearRampToValueAtTime(gain, now + fade);
  voice.authoredGain = gain;
  voice.ramp = fade > 0 ? { from, start: now, end: now + fade } : null;
  setParam(voice.source.playbackRate, pitch, now);
}

/**
 * Audio a LittleScript host generates (ABI 54): a bounded queue of interleaved
 * stereo frames `context` plays back to back. Each push becomes one AudioBuffer
 * scheduled where the last one ends, so `queued()` is the audio scheduled and
 * not yet heard — the latency the script's pushes add — and the queue holds at
 * most `seconds` of it: a push that does not fit is answered with the frames
 * that did. A context that is not running yet (autoplay) does not drain, so a
 * full queue holds until it resumes. An underrun is the schedule running out
 * while it was playing, counted once, when the next push finds the last buffer
 * already finished. Non-finite samples are written as silence.
 */
export function createGeneratedAudioSink(context, { seconds = 0.5, lead = 0.01, destination = context.destination } = {}) {
  const rate = context.sampleRate;
  const capacity = Math.max(1, Math.floor(rate * seconds));
  let end = 0, underruns = 0;
  const queued = () => Math.max(0, Math.round((end - context.currentTime) * rate));
  return {
    rate: () => rate,
    capacity: () => capacity,
    queued,
    underruns: () => underruns,
    push(samples) {
      const frames = Math.min(samples.length >> 1, capacity - queued());
      if (frames <= 0) return 0;
      const now = context.currentTime;
      if (end > 0 && end < now) underruns++;
      const start = Math.max(end, now + lead);
      const buffer = context.createBuffer(2, frames, rate);
      const left = buffer.getChannelData(0), right = buffer.getChannelData(1);
      for (let index = 0; index < frames; index++) {
        const l = samples[2 * index], r = samples[2 * index + 1];
        left[index] = Number.isFinite(l) ? l : 0;
        right[index] = Number.isFinite(r) ? r : 0;
      }
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(destination);
      source.start(start);
      end = start + frames / rate;
      return frames;
    },
  };
}

/**
 * Browser-owned decoding/output; the Player owns cue and video-frame schedules.
 *
 * `live` is the host's live-server grant (ADR-058, `liveGrant` in
 * live-stream.js): the media server a scene's `stream=` paths are watched on
 * and how to get a token for each. Without it no stream is opened and no
 * broadcast is published.
 *
 * `peers` is the lobby room the page joined (`{ lobby, iceServers? }`, a
 * `createLobbyClient`): a scene's `<mx:Video peer="N">` shows player N there
 * and a `<mx:Broadcast to="peers">` sends to them all (live-peers.js). The ICE
 * servers default to the live-server grant's.
 */
export function createMediaHost(player, canvas, { paused = false, onError, onFrame, live: liveServer, peers: peerRoom, networkGrant = null }) {
  const grant = liveGrant(liveServer);
  const document = canvas.ownerDocument;
  const browser = document?.defaultView ?? globalThis;
  const buffers = new Map();
  // The sounds the network grant refused: named by the scene, and never heard.
  const refusedSounds = new Set();
  const decodedAudio = new Map();
  let decodedAudioBytes = 0;
  const sources = new Set();
  const stoppedCues = new Set();
  const urls = new Map();
  const videos = new Map();
  // The capture devices the loaded scene names, and the open stream per
  // device. A device is a property of the scene, so it is read once per load
  // rather than sampled every frame; the stage walk it costs belongs here.
  const live = new Set();
  // Clips on a web server: fetched by URL, not read from the bundle.
  const network = new Set();
  // The players the loaded scene shows (`<mx:Video peer="N">`), read once per load.
  let shownPeers = [];
  const cameras = new Map();
  // Live streams the scene watches, keyed by their clips' live key
  // (`stream:<path>`): the video element showing one, and its watcher.
  const streams = new Map();
  let context = null;
  // Every sound the scene makes goes through this bus to the speakers, so a
  // scene broadcast can send the same mix (`sceneAudio`).
  let output = null;
  // The sink a script's `la.pushAudio` fills, and the gain that mutes it.
  let generated = null;
  let generatedGain = null;
  let frameCanvas = null;
  let frameContext = null;
  let disposed = false;
  let previousFrame = null;
  let requests = [];
  let cameraRequests = [];
  let cues = [];
  let fps = 0;
  let hasTimeline = true;
  let audioFrame = 0;
  let audioAnchor = null;
  let audioResuming = false;
  let audioBlocked = false;
  let audioFetchController = null;
  let muted = false;

  const decodeAudio = (bytes) => {
    const key = audioKey(bytes);
    const saved = decodedAudio.get(key);
    if (saved && sameBytes(saved.bytes, bytes)) {
      decodedAudio.delete(key);
      decodedAudio.set(key, saved);
      return saved.promise;
    }
    const entry = {
      bytes: bytes.slice(),
      promise: null,
      decodedBytes: 0,
    };
    entry.promise = context.decodeAudioData(bytes.slice().buffer).then((buffer) => {
      entry.decodedBytes = (buffer.length ?? 0) * (buffer.numberOfChannels ?? 0) * 4;
      decodedAudioBytes += entry.decodedBytes;
      while (decodedAudioBytes > AUDIO_CACHE_BYTES) {
        const evicted = [...decodedAudio].find(([oldKey, old]) =>
          old !== entry && old.decodedBytes > 0);
        if (!evicted) {
          decodedAudio.delete(key);
          decodedAudioBytes -= entry.decodedBytes;
          break;
        }
        decodedAudioBytes -= evicted[1].decodedBytes;
        decodedAudio.delete(evicted[0]);
      }
      return buffer;
    }, (error) => {
      decodedAudio.delete(key);
      throw error;
    });
    decodedAudio.set(key, entry);
    return entry.promise;
  };

  const report = (error) => {
    if (!disposed) onError(error instanceof Error ? error : new Error(String(error)));
  };
  const release = (entry) => {
    sources.delete(entry);
    entry.source.onended = null;
    entry.source.disconnect();
    entry.gain.disconnect();
    for (const node of entry.extra ?? []) node.disconnect();
  };
  const stop = (matches = () => true) => {
    for (const entry of [...sources]) {
      if (!matches(entry)) continue;
      entry.source.stop();
      release(entry);
    }
  };
  const resumeAudio = () => {
    if (!context || paused || context.state === "running" || audioResuming || audioBlocked) return;
    audioResuming = true;
    context.resume().then(() => {
      audioResuming = false;
      if (!disposed) {
        if (!paused && context.state !== "running") resumeAudio();
        try { syncCues(0); } catch (error) { report(error); }
      }
    }, (error) => {
      audioResuming = false;
      audioBlocked = true;
      report(error);
    });
  };
  // `cue` is the authored cue a sound is played for, and `params` a script's controls.
  const play = (sound, gain, looping, offset = 0, { cue = null, params = null } = {}) => {
    if (refusedSounds.has(sound)) return;
    const buffer = buffers.get(sound);
    if (!buffer) throw new Error(`LittleA: unknown audio clip "${sound}".`);
    if (!Number.isFinite(gain) || gain < 0) throw new Error(`LittleA: invalid gain for "${sound}".`);
    if (!looping && offset >= buffer.duration) return;
    const plan = cue?.envelope && cueGainPlan(cue.envelope, offset * fps);
    if (plan && plan.end <= plan.fade[0][0]) return;
    if (!cue && [...sources].filter((entry) => !entry.cue).length >= MAX_INTERACTIVE_VOICES) {
      const oldest = [...sources].find((entry) => !entry.cue);
      stop((entry) => entry === oldest);
      report(new Error("LittleA: audio voice limit: replaced oldest interactive voice."));
    }
    resumeAudio();
    const source = context.createBufferSource();
    const volume = context.createGain();
    source.buffer = looping ? loopBuffer(context, buffer) : buffer;
    source.loop = looping;
    source.playbackRate.value = cue ? (player.speed?.() ?? 1) : 1;
    volume.gain.value = muted ? 0 : gain;
    if (!plan) source.connect(volume);
    volume.connect(output);
    const entry = { source, gain: volume, authoredGain: gain, sound, cue: cue !== null };
    sources.add(entry);
    source.onended = () => release(entry);
    try {
      if (params) controlVoice(context, entry, output, params, muted);
      // A cue in the centre keeps the shorter graph: `pan` is left out of its event.
      else if (cue?.pan) panVoice(context, entry, output, cue.pan, muted);
      source.start(0, looping && buffer.duration > 0 ? offset % buffer.duration : offset);
      // Fades and keys ride their own gain nodes so mute and cue gain stay untouched.
      if (plan) entry.extra = [...(entry.extra ?? []), ...shapeCueGain(context, source, volume, plan, context.currentTime, fps * source.playbackRate.value)];
    } catch (error) {
      release(entry);
      throw error;
    }
  };
  const syncCues = (dt) => {
    if (!cues.length) return;
    const speed = player.speed?.() ?? 1;
    const held = paused || (hasTimeline && player.is_playing?.() === false) || speed === 0;
    if (held || context.state !== "running") {
      stop((entry) => entry.cue);
      previousFrame = null;
      audioAnchor = null;
      if (!held) resumeAudio();
      if (held || context.state !== "running") return;
    }
    const jumped = previousFrame !== null && (
      audioFrame < previousFrame || Math.abs((audioFrame - previousFrame) / fps - dt * speed) > 0.05
    );
    const drifted = audioAnchor && Math.abs(
      (audioFrame - audioAnchor.frame) / (fps * speed) - (context.currentTime - audioAnchor.time),
    ) > 0.1;
    if (jumped) stoppedCues.clear();
    if (jumped || drifted || (audioAnchor && audioAnchor.speed !== speed)) {
      stop((entry) => entry.cue);
      previousFrame = null;
    }
    if (previousFrame === null) audioAnchor = { frame: audioFrame, time: context.currentTime, speed };
    for (const cue of cues) {
      if (!stoppedCues.has(cue.clip) && cue.frame <= audioFrame && (previousFrame === null || cue.frame > previousFrame)) {
        play(cue.clip, cue.gain, cue.looping, (audioFrame - cue.frame) / fps, { cue });
      }
    }
    previousFrame = audioFrame;
  };
  const playVideo = (entry) => {
    if (!entry.playing || entry.pending || entry.blocked || !entry.video.paused) return;
    entry.pending = true;
    entry.video.play().then(() => {
      entry.pending = false;
      if (disposed || !entry.playing) entry.video.pause();
    }, (error) => {
      entry.pending = false;
      if (disposed || !entry.playing) return;
      entry.blocked = true;
      report(new Error(`LittleA: video playback (${entry.src}): ${error.message}`));
    });
  };
  const unlock = () => {
    if (disposed) return;
    audioBlocked = false;
    resumeAudio();
    for (const entry of videos.values()) {
      entry.blocked = false;
      playVideo(entry);
    }
  };
  canvas.addEventListener("pointerdown", unlock);
  canvas.addEventListener("keydown", unlock);

  const copyFrames = () => {
    let supplied = false;
    for (const { frame, entry } of requests) {
      const video = entry.video;
      if (video.readyState < 2 || video.seeking || Math.abs(video.currentTime - frame.sourceTime) > 0.02) continue;
      const width = frame.decodeWidth, height = frame.decodeHeight;
      if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0) {
        throw new Error(`LittleA: invalid video frame size (${frame.src}).`);
      }
      if (frameCanvas.width !== width) frameCanvas.width = width;
      if (frameCanvas.height !== height) frameCanvas.height = height;
      // The canvas is reused at an unchanged size, and a clip with alpha drawn
      // over the last frame would hand the Player both frames stacked.
      frameContext.clearRect(0, 0, width, height);
      frameContext.drawImage(video, 0, 0, width, height);
      const rgba = frameContext.getImageData(0, 0, width, height).data;
      if (!player.supplyVideoFrame(frame.src, frame.sourceTime, width, height, rgba)) {
        throw new Error(`LittleA: rejected decoded video frame (${frame.src}).`);
      }
      supplied = true;
    }
    return supplied;
  };
  const decoded = () => {
    if (disposed) return;
    try {
      // Sampling before supplying pixels distinguishes decoder-only changes
      // from a host edit/seek whose schedule and native text still need syncing.
      const synchronized = player.needs_render?.() === false;
      // A decode callback must use the latest schedule, never the frame that
      // started an asynchronous seek (the scene may have advanced meanwhile).
      for (const { frame, entry } of requests) seek(entry.video, frame.sourceTime);
      if (copyFrames()) onFrame({ synchronized });
    } catch (error) { report(error); }
  };
  const seek = (video, time) => {
    if (video.readyState >= 1 && !video.seeking && Math.abs(video.currentTime - time) > 0.02) {
      video.currentTime = time;
    }
  };
  const decoder = (slot, src) => {
    if (videos.has(slot)) return videos.get(slot);
    const url = urls.get(src) ?? (network.has(src) ? src : null);
    if (!url) throw new Error(`LittleA: missing video asset "${src}".`);
    const video = document.createElement("video");
    // A clip from a server is read back as pixels, so it is fetched with CORS:
    // without it the frame canvas taints and every copy would throw. A server
    // that does not allow it fails the load, which reports like any decode.
    if (network.has(src)) video.crossOrigin = "anonymous";
    const entry = { video, src, playing: false, pending: false, blocked: false, time: null };
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    video.onloadeddata = decoded;
    video.onseeked = decoded;
    video.onerror = () => report(new Error(`LittleA: video decode (${src}): ${video.error?.message ?? "failed"}`));
    videos.set(slot, entry);
    video.src = url;
    video.load();
    return entry;
  };

  // A live clip is never seeked: the frame it shows is the newest one the
  // device has displayed, so a stream is opened once per device and every clip
  // watching it draws the same pixels. Asking twice would prompt the user
  // twice, and pausing a stream to scrub the stage would freeze a person
  // mid-gesture, so `sync` only ever reads what is already playing.
  // `"user"` and `"environment"` name a direction the browser can honour;
  // `"default"` names none, so it asks the platform for the device it prefers.
  const cameraConstraints = (device) =>
    device === "default" ? { video: true } : { video: { facingMode: device } };

  const openCamera = (device) => {
    const video = document.createElement("video");
    const entry = { video, stream: null, pending: true, refused: false };
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    video.onerror = () => report(new Error(`LittleA: camera ("${device}"): ${video.error?.message ?? "failed"}`));
    cameras.set(device, entry);
    const mediaDevices = browser.navigator?.mediaDevices;
    if (!mediaDevices?.getUserMedia) {
      entry.pending = false;
      entry.refused = true;
      report(new Error(`LittleA: no capture device support, so camera "${device}" shows nothing.`));
      return entry;
    }
    mediaDevices.getUserMedia(cameraConstraints(device)).then(
      (stream) => {
        if (disposed || cameras.get(device) !== entry) {
          for (const track of stream.getVideoTracks()) track.stop();
          return;
        }
        entry.pending = false;
        entry.stream = stream;
        video.srcObject = stream;
        video.play().catch(() => {});
      },
      (error) => {
        if (disposed || cameras.get(device) !== entry) return;
        entry.pending = false;
        entry.refused = true;
        report(new Error(`LittleA: camera "${device}" refused: ${error.message ?? error}`));
      },
    );
    return entry;
  };

  const releaseCamera = (entry) => {
    // A stopped track is what turns the camera light off; dropping the element
    // alone keeps the device open for the rest of the page's life.
    for (const track of entry.stream?.getVideoTracks() ?? []) track.stop();
    entry.stream = null;
    entry.video.onerror = null;
    entry.video.pause();
    entry.video.srcObject = null;
    entry.video.remove();
  };

  // The page's own WebRTC, fetch and clock, taken from the canvas's window
  // like its media devices.
  const pageRtc = () => ({
    fetch: browser.fetch?.bind(browser),
    RTCPeerConnection: browser.RTCPeerConnection,
    MediaStream: browser.MediaStream,
    setTimeout: browser.setTimeout?.bind(browser),
    clearTimeout: browser.clearTimeout?.bind(browser),
  });

  // A live stream is opened once per path and shared by every clip watching
  // it, like a capture device, and only through the host's grant: a scene
  // names a path, never a server. The watcher keeps trying a stream that is
  // not live yet and tells the Player what it sees of it, whose
  // `on="stream:..."` listeners answer each change.
  const openStream = (path) => {
    const key = `stream:${path}`;
    const video = document.createElement("video");
    const entry = { path, video, stream: null, watcher: null, audible: false };
    video.muted = true;
    video.playsInline = true;
    video.onerror = () => report(new Error(`LittleA: stream "${path}": ${video.error?.message ?? "failed"}`));
    streams.set(key, entry);
    const current = () => !disposed && streams.get(key) === entry;
    entry.watcher = watchLiveStream({
      grant,
      path,
      ...pageRtc(),
      onStream: (mediaStream) => {
        if (!current()) return;
        entry.stream = mediaStream;
        video.srcObject = mediaStream;
        video.play().catch(() => {});
      },
      onFact: (fact, atMs) => {
        if (!current()) return null;
        try {
          const seen = player.observeStream(path, fact, atMs);
          if (seen.changed) onFrame?.();
          return seen.waitMs;
        } catch (error) {
          report(error);
          return null;
        }
      },
      onError: (error) => {
        if (current()) report(error);
      },
    });
  };

  const releaseStream = (entry) => {
    entry.watcher?.dispose();
    entry.watcher = null;
    entry.stream = null;
    entry.video.onerror = null;
    entry.video.pause();
    entry.video.srcObject = null;
    entry.video.remove();
  };

  // The scene's own sound for a scene broadcast, mixed with the microphone
  // when one is named: the speakers' bus, tapped.
  const sceneAudio = (microphone) => {
    if (!context?.createMediaStreamDestination || !output) return null;
    const sink = context.createMediaStreamDestination();
    output.connect(sink);
    const voice = microphone ? context.createMediaStreamSource(microphone) : null;
    voice?.connect(sink);
    return {
      track: sink.stream.getAudioTracks()[0],
      release() {
        output?.disconnect(sink);
        voice?.disconnect();
      },
    };
  };

  // The other players in the page's lobby room: one copy for every browser
  // host (live-peers.js). A room the page passed that cannot carry calls is
  // said once, and the scene goes on without it.
  let peers = null;
  if (peerRoom) {
    try {
      peers = createLivePeers({
        peers: { lobby: peerRoom.lobby, iceServers: peerRoom.iceServers ?? grant?.iceServers ?? [], live: grant },
        createVideo: () => {
          const video = document.createElement("video");
          video.muted = true;
          video.playsInline = true;
          return video;
        },
        pageRtc,
        report,
        onChange: () => onFrame?.(),
      });
    } catch (error) {
      report(error);
    }
  }

  // The scene's broadcasts: one copy for every browser host (live-broadcasts.js).
  const casts = createBroadcasts({
    player,
    grant,
    canvas,
    getUserMedia: (constraints) => browser.navigator.mediaDevices.getUserMedia(constraints),
    pageRtc,
    report,
    sceneAudio,
    peers,
  });

  const copyCameraFrames = () => {
    const delivered = new Set();
    let supplied = false;
    for (const frame of cameraRequests) {
      const { camera, decodeWidth: width, decodeHeight: height } = frame;
      // A refused or still-pending prompt leaves the clip at its placeholder;
      // that is the honest answer, and it must not look like a decode failure.
      // A live key names a capture device, a stream (`stream:<path>`) or a
      // player in the lobby room (`peer:<n>`); all share one frame-copy
      // pipeline once a MediaStream is attached.
      const entry = cameras.get(camera) ?? streams.get(camera) ?? peers?.entry(camera);
      if (!entry?.stream || entry.video.readyState < 2) continue;
      if (!Number.isSafeInteger(width) || width <= 0
          || !Number.isSafeInteger(height) || height <= 0) {
        throw new Error(`LittleA: invalid camera frame size (${camera}).`);
      }
      const name = `${camera}\0${width}x${height}`;
      if (delivered.has(name)) continue;
      delivered.add(name);
      if (frameCanvas.width !== width) frameCanvas.width = width;
      if (frameCanvas.height !== height) frameCanvas.height = height;
      frameContext.clearRect(0, 0, width, height);
      frameContext.drawImage(entry.video, 0, 0, width, height);
      const rgba = frameContext.getImageData(0, 0, width, height).data;
      if (!player.supplyCameraFrame(camera, width, height, rgba)) {
        throw new Error(`LittleA: rejected camera frame (${camera}).`);
      }
      supplied = true;
    }
    return supplied;
  };

  // A `<mx:PoseRecorder>` is measured from the device rather than from the
  // stage, so it gets its own copy at the size the camera delivers: a take
  // measured off the texture above would be a take of a thumbnail. The Player
  // folds a recorder's lens into `liveCameras()`, so a scene that only records
  // — and shows nothing — still has a device open to read.
  const copyPoseFrames = () => {
    if (!frameContext) return;
    for (const device of player.poseCameras?.() ?? []) {
      const entry = cameras.get(device);
      const video = entry?.video;
      if (!entry?.stream || video.readyState < 2) continue;
      const width = video.videoWidth | 0;
      const height = video.videoHeight | 0;
      if (!width || !height) continue;
      if (frameCanvas.width !== width) frameCanvas.width = width;
      if (frameCanvas.height !== height) frameCanvas.height = height;
      frameContext.clearRect(0, 0, width, height);
      frameContext.drawImage(video, 0, 0, width, height);
      const rgba = frameContext.getImageData(0, 0, width, height).data;
      player.supplyPoseFrame(device, width, height, rgba);
    }
  };

  // `<mx:Download>` puts a take in the outbox, and this runtime is the page, so
  // the page is what names the file and starts the save. An author who named no
  // file gets the recorder's id, which is the identity the scene gave the take.
  const saveTakes = () => {
    for (const { recorder, name, text } of player.drainPoseArtifacts?.() ?? []) {
      const filename = name ?? `${recorder}-pose.json`;
      const url = browser.URL.createObjectURL(
        new browser.Blob([text], { type: "application/json" }),
      );
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      // The browser reads the bytes after this turn, so the URL outlives the click.
      browser.setTimeout(() => browser.URL.revokeObjectURL(url), 30_000);
    }
  };

  return {
    async load() {
      cues = player.audio_events?.() ?? [];
      if (cues.length) {
        fps = player.fps();
        if (!Number.isFinite(fps) || fps <= 0) throw new Error("LittleA: audio cues require a positive frame rate.");
        hasTimeline = (player.total_frames?.() ?? 1) > 0;
      }
      const clips = player.audio_clips?.() ?? [];
      buffers.clear();
      refusedSounds.clear();
      if (clips.length) {
        if (!context) {
          const AudioContext = browser.AudioContext ?? browser.webkitAudioContext;
          if (!AudioContext) throw new Error("LittleA: Web Audio is unavailable.");
          context = new AudioContext();
          output = context.createGain();
          output.connect(context.destination);
          if (paused) await context.suspend();
        }
        const controller = new AbortController();
        audioFetchController?.abort();
        audioFetchController = controller;
        const stale = () => disposed || audioFetchController !== controller;
        try {
          const atOnce = Math.min(AUDIO_FETCH_CONCURRENCY, networkGrant?.maxConcurrent ?? AUDIO_FETCH_CONCURRENCY);
          for (let start = 0; start < clips.length; start += atOnce) {
            if (stale()) return;
            await Promise.all(clips.slice(start, start + atOnce).map(async ({ id, bytes, src }) => {
              if (stale()) return;
              // URL-based audio: fetch the bytes from the network
              const audioBytes = (bytes && bytes.length > 0) ? bytes : await fetchAudioUrl(src, {
                grant: networkGrant, base: document?.baseURI, signal: controller.signal,
              });
              if (stale()) return;
              if (audioBytes === null) {
                refusedSounds.add(id);
                report(new Error(`LittleA: sound "${id}" is left out; its src has no network grant: ${src}`));
                return;
              }
              const buffer = await decodeAudio(audioBytes);
              if (!stale()) buffers.set(id, buffer);
            }));
          }
        } catch (error) {
          if (stale()) return;
          throw error;
        }
        if (stale()) return;
      }
      if (disposed) return;
      live.clear();
      for (const device of player.liveCameras?.() ?? []) live.add(device);
      network.clear();
      for (const src of player.networkVideos?.() ?? []) network.add(src);
      for (const [device, entry] of [...cameras]) {
        if (live.has(device)) continue;
        releaseCamera(entry);
        cameras.delete(device);
      }
      // Live streams follow the same open-once rule as cameras, and open only
      // through the host's grant.
      const watched = new Set((player.liveStreams?.() ?? []).map((path) => `stream:${path}`));
      for (const [key, entry] of [...streams]) {
        if (watched.has(key)) continue;
        releaseStream(entry);
        streams.delete(key);
      }
      if (watched.size && !grant) {
        const paths = [...watched].map((key) => JSON.stringify(key.slice("stream:".length))).join(", ");
        report(new Error(`LittleA: this scene watches ${paths}, but its host granted no live server.`));
      } else {
        for (const key of watched) if (!streams.has(key)) openStream(key.slice("stream:".length));
      }
      // A `<mx:Video peer="N">` shows a player in the page's lobby room. The seats
      // go to the module whole, so a clip that left the stage frees its read.
      shownPeers = player.peerSlots?.() ?? [];
      peers?.show(peerSeats(shownPeers));
      if (shownPeers.length && !peers) {
        report(new Error(`LittleA: this scene shows player ${shownPeers.join(", ")}, but its host joined no lobby.`));
      }
      casts.reconcile();
      cues = cues.filter((cue) => !refusedSounds.has(cue.clip));
      for (const cue of cues) {
        if (!buffers.has(cue.clip)) throw new Error(`LittleA: unknown audio clip "${cue.clip}".`);
      }
      for (const { src, bytes } of player.video_assets?.() ?? []) {
        // URL-based video: use the src directly; bundle-packed video: create a blob URL
        if (bytes && bytes.length > 0) {
          urls.set(src, browser.URL.createObjectURL(new browser.Blob([bytes.slice()], { type: "video/mp4" })));
        } else {
          urls.set(src, src);
        }
      }
      if (urls.size || network.size || live.size || streams.size || shownPeers.length) {
        frameCanvas = document.createElement("canvas");
        frameContext = frameCanvas.getContext("2d", { willReadFrequently: true });
        if (!frameContext) throw new Error("LittleA: a Canvas2D context is required to decode video frames.");
      }
    },

    soundRequests(batch) {
      if (disposed) return;
      for (const request of batch) {
        if (request.action === "playEx" || request.action === "update") validateSoundRequest(request);
        if (request.action === "stop") {
          stop((entry) => !request.sound || entry.sound === request.sound);
          for (const cue of cues) {
            if (!request.sound || cue.clip === request.sound) stoppedCues.add(cue.clip);
          }
        }
        else if (request.action === "play") play(request.sound, request.gain, Boolean(request.loop));
        else if (request.action === "playEx") play(request.sound, request.gain, Boolean(request.loop), 0, { params: request });
        else if (request.action === "update") {
          if (refusedSounds.has(request.sound)) continue;
          if (!buffers.has(request.sound)) throw new Error(`LittleA: unknown audio clip "${request.sound}".`);
          for (const entry of sources) {
            if (entry.cue || entry.sound !== request.sound) continue;
            controlVoice(context, entry, output, request, muted);
          }
        }
        else throw new Error(`LittleA: unknown sound action "${request.action}".`);
      }
    },

    setMuted(value) {
      muted = Boolean(value);
      for (const entry of sources) {
        if (entry.mute) entry.mute.gain.value = muted ? 0 : 1;
        else entry.gain.gain.value = muted ? 0 : entry.authoredGain;
      }
      if (generatedGain) generatedGain.gain.value = muted ? 0 : 1;
      for (const { frame, entry } of requests) entry.video.muted = muted || frame.muted;
      for (const entry of streams.values()) entry.video.muted = muted || !entry.audible;
      for (const [, entry] of peers?.remote() ?? []) entry.video.muted = muted || !entry.audible;
    },

    /**
     * The sink a ScriptHost's `la.pushAudio` writes to (ABI 54). Nothing is
     * opened until a script asks: the first `audioRate()`, `queuedAudio()` or
     * push creates this host's AudioContext (suspended while paused, resumed by
     * the same unlock as its sounds) and the queue on it.
     */
    generatedAudio() {
      const sink = () => {
        if (disposed) return null;
        if (!generated) {
          if (!context) {
            const AudioContext = browser.AudioContext ?? browser.webkitAudioContext;
            if (!AudioContext) return null;
            context = new AudioContext();
            output = context.createGain();
            output.connect(context.destination);
            if (paused) context.suspend().catch(report);
          }
          generatedGain = context.createGain();
          generatedGain.gain.value = muted ? 0 : 1;
          generatedGain.connect(output);
          generated = createGeneratedAudioSink(context, { destination: generatedGain });
        }
        return generated;
      };
      return {
        rate: () => sink()?.rate() ?? 0,
        queued: () => sink()?.queued() ?? 0,
        push: (samples) => sink()?.push(samples) ?? 0,
        underruns: () => generated?.underruns() ?? 0,
      };
    },

    /** The host rendered a frame; a scene broadcast sends it. */
    frameRendered: () => casts.frame(),
    needsSync: () => !disposed && (cues.length > 0 || urls.size > 0 || network.size > 0 || live.size > 0 || streams.size > 0
      || shownPeers.length > 0 || casts.declares),
    hasVideo: () => !disposed && (urls.size > 0 || network.size > 0 || live.size > 0 || streams.size > 0 || shownPeers.length > 0),

    sync(nextPaused, dt = 0) {
      if (disposed) return;
      // Reconcile off the document, not off what the last read found: a
      // `<mx:Broadcast>` added after load has nothing else to open it. The read
      // costs one call, as the pose drains below it do on every sync.
      casts.reconcile();
      if (nextPaused !== paused) {
        if (nextPaused) {
          stop((entry) => entry.cue);
          if (context) context.suspend().catch(report);
        }
        else stoppedCues.clear();
        previousFrame = null;
        audioAnchor = null;
        paused = nextPaused;
        if (!paused) resumeAudio();
      }
      if (cues.length) {
        // Sound-only scenes have no global visual timeline. Their cue clock
        // still advances by the same bounded step as the scene, not wall time.
        audioFrame = hasTimeline ? player.playhead() : audioFrame + (paused ? 0 : dt * fps);
        if (!Number.isFinite(audioFrame)) throw new Error("LittleA: invalid audio playhead.");
        syncCues(dt);
      }
      const occurrences = new Map();
      const active = new Set();
      requests = [];
      cameraRequests = [];
      for (const device of live) if (!cameras.has(device)) openCamera(device);
      if (videos.size || urls.size || network.size || live.size || streams.size || shownPeers.length) {
        player.clearVideoFrames();
        for (const frame of player.video_frame?.() ?? []) {
          const liveKey = frame.live ?? frame.camera;
          if (liveKey) {
            // A live frame (a device, a stream or a peer) has no source
            // position and no file, so it never reaches `decoder()`, which
            // would call a missing asset an error. It is supplied under its
            // live key from whatever that source shows.
            frame.camera = liveKey;
            cameraRequests.push(frame);
            continue;
          }
          const occurrence = occurrences.get(frame.src) ?? 0;
          occurrences.set(frame.src, occurrence + 1);
          const slot = `${frame.src}\0${occurrence}`;
          const entry = decoder(slot, frame.src);
          active.add(slot);
          const delta = entry.time === null ? null : frame.sourceTime - entry.time;
          if (dt > 0) {
            entry.playing = !paused && (delta === null || Math.abs(delta) > 1e-6);
            // The source-time schedule already incorporates trim, loop and rate.
            if (delta > 0) entry.video.playbackRate = Math.min(16, Math.max(0.0625, delta / dt));
          } else if (paused) entry.playing = false;
          entry.time = frame.sourceTime;
          entry.video.muted = muted || frame.muted;
          seek(entry.video, frame.sourceTime);
          if (entry.playing) playVideo(entry);
          else if (!entry.video.paused) entry.video.pause();
          requests.push({ frame, entry });
        }
      }
      for (const [slot, entry] of videos) {
        if (active.has(slot)) continue;
        entry.playing = false;
        entry.time = null;
        entry.video.pause();
      }
      // A stream carries sound: it plays while any clip watching it is
      // unmuted and the scene is playing, and the host's mute silences all.
      for (const [key, entry] of [...streams, ...(peers?.remote() ?? [])]) {
        entry.audible = !paused && cameraRequests.some((frame) => frame.camera === key && !frame.muted);
        entry.video.muted = muted || !entry.audible;
      }
      copyFrames();
      copyCameraFrames();
      copyPoseFrames();
      saveTakes();
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      audioFetchController?.abort();
      audioFetchController = null;
      canvas.removeEventListener("pointerdown", unlock);
      canvas.removeEventListener("keydown", unlock);
      // The visitor's camera and microphone go first, whatever fails after them.
      casts.dispose();
      peers?.dispose();
      for (const entry of cameras.values()) releaseCamera(entry);
      cameras.clear();
      for (const entry of streams.values()) releaseStream(entry);
      streams.clear();
      stop();
      for (const { video } of videos.values()) {
        video.onloadeddata = video.onseeked = video.onerror = null;
        video.pause();
        video.removeAttribute("src");
        video.load();
        video.remove();
      }
      for (const url of urls.values()) browser.URL.revokeObjectURL(url);
      videos.clear();
      urls.clear();
      requests = [];
      cameraRequests = [];
      buffers.clear();
      decodedAudio.clear();
      decodedAudioBytes = 0;
      if (context) context.close().catch((error) => onError(error));
      // Last: the Player of a scene that failed may refuse the call.
      if (frameCanvas) player.clearVideoFrames();
    },
  };
}
