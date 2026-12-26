// Bandwidth adaptation for one media session (ADR-058, beyond eight peers).
//
// A mesh of eight can afford to send whatever its encoder picks. A room that
// reads a player from a relay cannot: the same upload feeds every reader of the
// path, so a publisher that ignores congestion loses packets for all of them at
// once. This module turns what a connection reports into one decision — which of
// the simulcast layers to send — and nothing else, so the rule that keeps a room
// watchable is testable without a network.
//
// Layers are named by their bitrate, highest first (`media-policy.js`): layer 0
// is the best picture, the last is the one that survives a bad line. A move down
// is taken on the first sign of congestion, because a lost packet costs more than
// a soft picture; a move up waits for room that holds, because a layer tried too
// soon costs the same packet it was meant to save.

export const BANDWIDTH = Object.freeze({
  /** How often a session is measured. */
  sampleMs: 1_000,
  /**
   * How long a connection's own estimate is left to settle before it counts. It
   * starts low and climbs over the first second or two on any line, and it never
   * climbs far past what is sent: a layer cut on the first reading keeps the
   * estimate too low to climb back, on a line with room for everything.
   */
  settleMs: 3_000,
  /** Least time between two moves, so one bad second does not fall through every layer. */
  holdMs: 3_000,
  /** Fraction of packets lost that means congested. */
  lossHigh: 0.08,
  /** And what says the line is clean enough to try a better layer. */
  lossLow: 0.01,
  /** Round trip, in milliseconds, past which the queue is building. */
  rttHigh: 300,
  rttLow: 150,
  /** What the connection has to be carrying of a layer for it to be the wrong layer. */
  starveRatio: 0.6,
  /** And how much of the layer above it it has to afford before trying that layer back. */
  growRatio: 0.9,
  /** How many good measurements a better layer waits for. */
  growAfter: 4,
});

/**
 * What a connection is carrying, from one `RTCPeerConnection.getStats()` report.
 * Missing entries read as unknown (`null`) rather than zero, so a browser that
 * reports no estimate holds the current layer instead of being cut for nothing.
 *
 * The report is maplike, so its entries are its `values()`. It lists every
 * candidate pair ICE tried; the one in use is the one its transport names, or the
 * one that says so itself where a browser reports no transport. What the far end
 * lost of the streams sent here is on `remote-inbound-rtp`.
 * @param {RTCStatsReport | Map<string, {type?: string, [key: string]: unknown}> | null | undefined} report
 */
export function measure(report) {
  const entries = report ? [...report.values()] : [];
  const routes = new Set(entries.filter((entry) => entry.type === "transport" && entry.selectedCandidatePairId)
    .map((entry) => entry.selectedCandidatePairId));
  const inUse = (pair) => (routes.size ? routes.has(pair.id) : pair.selected ?? pair.nominated ?? true);
  let kbps = null, rttMs = null, loss = null;
  for (const entry of entries) {
    if (entry.type === "candidate-pair" && inUse(entry)) {
      const bits = Number(entry.availableOutgoingBitrate);
      if (Number.isFinite(bits) && bits > 0) kbps = Math.round(bits / 1_000);
      const rtt = Number(entry.currentRoundTripTime);
      if (Number.isFinite(rtt) && rtt >= 0) rttMs = Math.round(rtt * 1_000);
    } else if (entry.type === "remote-inbound-rtp") {
      const fraction = Number(entry.fractionLost);
      if (Number.isFinite(fraction) && fraction >= 0) loss = Math.max(loss ?? 0, Math.min(fraction, 1));
    }
  }
  return { kbps, rttMs, loss };
}

/**
 * One measurement's decision. Pure, so a room's reaction to a bad line is a fact
 * a test states rather than a behaviour a run happens to show.
 * @param {object} options
 * @param {number[]} options.layers each layer's bitrate, highest first
 * @param {number} options.layer the layer being sent now
 * @param {{kbps: number|null, loss: number|null, rttMs: number|null}} options.sample
 * @param {number} options.sinceTime what `now` said at the last move
 * @param {number} options.now
 * @param {number} [options.good] measurements in a row that asked for better
 * @param {object} [options.rules] fields to hold at another value than `BANDWIDTH` ships
 */
export function stepLayer({ layers, layer, sample, sinceTime, now, good = 0, rules = {} }) {
  const of = { ...BANDWIDTH, ...rules };
  const held = { layer, good, changed: false, reason: null };
  if (!Array.isArray(layers) || !layers.length) return held;
  const current = Math.min(Math.max(layer, 0), layers.length - 1);
  const congested = (sample.loss ?? 0) > of.lossHigh
    || (sample.rttMs ?? 0) > of.rttHigh
    || (sample.kbps ?? Infinity) < layers[current] * of.starveRatio;
  if (now - sinceTime < of.holdMs && !(congested && current < layers.length - 1)) return { ...held, layer: current };

  if (congested && current < layers.length - 1) {
    return {
      layer: current + 1, good: 0, changed: true, reason: "congested",
      kbps: layers[current + 1],
    };
  }
  if (current > 0) {
    const clean = (sample.loss ?? 1) <= of.lossLow && (sample.rttMs ?? Infinity) <= of.rttLow;
    const room = (sample.kbps ?? 0) >= layers[current - 1] * of.growRatio;
    if (clean && room) {
      const streak = good + 1;
      if (streak >= of.growAfter) return { layer: current - 1, good: 0, changed: true, reason: "headroom", kbps: layers[current - 1] };
      return { layer: current, good: streak, changed: false, reason: null };
    }
  }
  return { layer: current, good: 0, changed: false, reason: null };
}

/**
 * Watch one connection and say when its layer changes.
 * @param {object} options
 * @param {() => Promise<RTCStatsReport | null | undefined>} options.getStats the session's own report
 * @param {number[]} options.layers
 * @param {(decision: {layer: number, kbps: number, reason: string}) => void} options.onLayer
 * @param {(error: Error) => void} [options.onError]
 * @param {Function} [options.setTimeout]
 * @param {() => number} [options.now]
 */
export function watchBandwidth({ getStats, layers, onLayer, onError = () => {},
  setTimeout: later = globalThis.setTimeout, clearTimeout: cancel = globalThis.clearTimeout, now = () => Date.now() }) {
  let state = { layer: 0, good: 0, since: 0 };
  let timer = null;
  let stopped = false;
  let estimatedSince = null;
  const poll = async () => {
    if (stopped) return;
    let sample;
    try {
      sample = measure(await getStats());
    } catch (error) {
      onError(error instanceof Error ? error : new Error(String(error)));
      timer = later(poll, BANDWIDTH.sampleMs);
      return;
    }
    if (stopped) return;
    if (sample.kbps !== null) {
      estimatedSince ??= now();
      if (now() - estimatedSince < BANDWIDTH.settleMs) sample.kbps = null;
    }
    const next = stepLayer({ layers, layer: state.layer, sample, sinceTime: state.since, now: now(), good: state.good });
    state = { layer: next.layer, good: next.good, since: next.changed ? now() : state.since };
    if (next.changed) onLayer({ layer: next.layer, kbps: next.kbps, reason: next.reason });
    timer = later(poll, BANDWIDTH.sampleMs);
  };
  poll();
  return {
    get layer() {
      return state.layer;
    },
    stop() {
      stopped = true;
      cancel(timer);
      timer = null;
    },
  };
}
