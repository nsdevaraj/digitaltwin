/** The engine's limits on one display frame, which a host does not restate:
 * `HostClock`'s, as a Player answers them. A Player that answers no usable pair
 * is older than this module, and guessing for it would be a second owner. */
export function hostClockLimits(player) {
  const { maxFrameSec, maxFrameSteps } = player.hostClockLimits?.() ?? {};
  if (!Number.isFinite(maxFrameSec) || maxFrameSec < 0 || !(maxFrameSteps > 0)) {
    throw new Error("Invalid native frame limit: Player.hostClockLimits() must return a finite, non-negative maxFrameSec and a positive maxFrameSteps");
  }
  return { maxFrameSec, maxFrameSteps };
}

/** The seconds each display frame is worth. A late frame is worth at most
 * `maxFrameSec`, and at most `maxFrameSteps` steps of a scene that runs at
 * `fps()`, which is asked on every frame because a clock may be made before
 * its scene is loaded. The time over the limit is dropped here, before anything
 * is stepped or journaled, so a replay takes the journal's ticks as they are.
 *
 * Only the timeline starts with a known timestamp. A session starts (and
 * resumes) at zero and records the seconds it requested, not the number of
 * fixed steps its script happened to consume. */
export function makeFrameClock({ startMs = null, maxFrameSec, maxFrameSteps, fps }) {
  let last = startMs;
  return {
    reset() { last = null; },
    advance(nowMs) {
      // rAF can deliver the previous refresh's timestamp before startMs.
      const cap = Math.min(maxFrameSec, maxFrameSteps / Math.max(fps(), 1));
      const dtSec = last === null ? 0 : Math.min(Math.max(nowMs - last, 0) / 1000, cap);
      last = nowMs;
      return { dtSec };
    },
  };
}

// An input-only frame may release a disconnected controller while paused.
// It must not even sample the clock, let alone tick or present the scene.
export function runPlaybackFrame({ current, input, clock, nowMs, pump, tick, present, schedule, fail }) {
  if (!current()) return false;
  try {
    if (!input || input()) {
      const step = clock.advance(nowMs);
      if (pump) pump(step);
      else {
        const result = tick(step.dtSec);
        present(step, result);
      }
    }
    schedule();
    return true;
  } catch (error) {
    fail(error);
    return false;
  }
}

// One pending request, including when a host action during the tick asks for
// another. The initial schedule can throw synchronously to its caller; every
// subsequent request is part of the preceding frame's fault handling.
export function createPlaybackLoop(browser, host) {
  let pending = null;
  const schedule = () => {
    if (pending !== null || !host.current() || host.shouldSchedule?.() === false) return;
    pending = browser.requestAnimationFrame(step);
  };
  const step = (nowMs) => {
    pending = null;
    runPlaybackFrame({ ...host, nowMs, schedule });
  };
  const cancel = () => {
    if (pending !== null) browser.cancelAnimationFrame(pending);
    pending = null;
  };
  return { schedule, cancel };
}

/** The pump of a session that turns its own frames. `turn` is for work outside a
 * display frame: what loading or pausing a scene left to drain and present. */
export function sessionPump(browser, host) {
  return { ...createPlaybackLoop(browser, host), turn: (work) => { work(); } };
}

/** The pump of a session whose host turns the frames, and so does all of that work. */
export function hostPump() {
  return { schedule() {}, cancel() {}, turn() {} };
}
