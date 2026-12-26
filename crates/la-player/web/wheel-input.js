import { attachTouchInput } from "./touch-input.js";

/** How a movement of `onWheel` was made: the numbers a script is given (ABI 56). */
export const WHEEL = Object.freeze({ scroll: 0, pinch: 1, drag: 2 });
/** The pixels of one line, for a wheel that counts in lines. */
const LINE_PX = 16;

/**
 * Keep the fingers on `canvas` for the scene: a page that may scroll or zoom with them takes them
 * away after a few pixels. Where the page's author said what the fingers do, on the canvas or on
 * anything around it, that stays. Returns what puts it back.
 */
function keepFingers(canvas, browser) {
  if (!canvas.style || !browser?.getComputedStyle) return () => {};
  for (let node = canvas; node; node = node.parentElement ?? node.getRootNode?.().host) {
    const said = browser.getComputedStyle(node).touchAction;
    if (said && said !== "auto") return () => {};
  }
  const before = canvas.style.touchAction;
  canvas.style.touchAction = "none";
  return () => { if (canvas.style.touchAction === "none") canvas.style.touchAction = before; };
}

/**
 * A wheel, two fingers on a pad and a drag with the right button, for a script's `onWheel`.
 * Attach it only for a script that has one: the canvas then keeps the fingers too.
 *
 * `move(x, y, dx, dy, how)` is given stage pixels and answers whether the scene took it. What it
 * did not take stays the page's, which scrolls, zooms or opens its menu. A drag begins with a
 * movement of nothing. A browser reports a pinch on a pad as a wheel with Ctrl held, whose travel
 * is a hundred times the logarithm of how much smaller the fingers made it, and that number is
 * passed on as it is.
 */
export function attachWheelInput(canvas, { stageSize, move, active = () => true, onError, browser = canvas.ownerDocument?.defaultView }) {
  const removers = [keepFingers(canvas, browser)];
  let held = null, took = false;
  const place = (event) => {
    const rect = canvas.getBoundingClientRect(), [width, height] = stageSize();
    if (!(rect.width > 0 && rect.height > 0)) return null;
    const across = width / rect.width, down = height / rect.height;
    return { x: (event.clientX - rect.left) * across, y: (event.clientY - rect.top) * down, across, down, height };
  };
  const listen = (name, callback) => {
    const listener = (event) => {
      if (!active()) return;
      try { callback(event); } catch (error) { onError(error); }
    };
    canvas.addEventListener(name, listener, { passive: false });
    removers.push(() => canvas.removeEventListener(name, listener, { passive: false }));
  };
  listen("wheel", (event) => {
    // A pane under the pointer may have scrolled already.
    const at = event.defaultPrevented ? null : place(event);
    if (!at) return;
    // Lines and pages are turned into pixels of the page, and those into the stage's.
    const pixels = event.deltaMode === 1 ? LINE_PX : event.deltaMode === 2 ? at.height / at.down : 1;
    const taken = event.ctrlKey ? move(at.x, at.y, event.deltaX, event.deltaY, WHEEL.pinch)
      : move(at.x, at.y, event.deltaX * pixels * at.across, event.deltaY * pixels * at.down, WHEEL.scroll);
    if (taken) event.preventDefault();
  });
  listen("pointerdown", (event) => {
    if (event.button !== 2 || event.pointerType === "touch") return;
    const at = place(event);
    took = Boolean(at && move(at.x, at.y, 0, 0, WHEEL.drag));
    if (!took) return;
    held = { id: event.pointerId, x: at.x, y: at.y };
    canvas.setPointerCapture?.(event.pointerId);
  });
  listen("pointermove", (event) => {
    if (held?.id !== event.pointerId) return;
    const at = place(event), dx = at ? at.x - held.x : 0, dy = at ? at.y - held.y : 0;
    if (dx === 0 && dy === 0) return;
    held = { id: held.id, x: at.x, y: at.y };
    move(at.x, at.y, dx, dy, WHEEL.drag);
  });
  for (const name of ["pointerup", "pointercancel", "lostpointercapture"]) {
    listen(name, (event) => { if (held?.id === event.pointerId) held = null; });
  }
  // A right button that moves the scene opens no menu of the page's. Some systems open it on the
  // way down and some on the way up.
  listen("contextmenu", (event) => { if (took && event.button === 2) event.preventDefault(); });
  return { dispose() { for (const remove of removers.splice(0)) remove(); held = null; } };
}

/**
 * Everything above for a host that runs a `ScriptHost` itself instead of a session, and nothing
 * for a script without these exports. `run(fn)` runs an input as the host runs any other: it
 * settles a paused scene, draws, and returns what `fn` did. `toStage(x, y)` turns a place on the
 * canvas into one on the stage where the two differ. With an `onWheel`, `onTouch` hears the
 * fingers too.
 */
export function attachScriptInput(canvas, script, {
  stageSize, run, onError, active = () => true, toStage = (x, y) => [x, y], browser = canvas.ownerDocument?.defaultView,
}) {
  const hears = (name) => typeof script.instance.exports[name] === "function";
  const parts = [];
  if (hears("onWheel")) {
    parts.push(attachWheelInput(canvas, {
      stageSize, active, onError, browser,
      move(x, y, dx, dy, how) {
        const at = toStage(x, y), to = toStage(x + dx, y + dy);
        const by = how === WHEEL.pinch ? [dx, dy] : [to[0] - at[0], to[1] - at[1]];
        return run(() => script.call("onWheel", ...at, ...by, how));
      },
    }));
    if (hears("onTouch")) {
      parts.push(attachTouchInput(canvas, {
        get disposed() { return !active(); },
        player: { stage_size: stageSize },
        setTouch: (id, x, y, down) => { run(() => script.call("onTouch", id, ...toStage(x, y), down ? 1 : 0)); },
      }, { onError }));
    }
  }
  if (hears("onReducedMotion")) {
    parts.push(followReducedMotion(browser, (reduced) => { if (active()) run(() => script.call("onReducedMotion", reduced ? 1 : 0)); }, onError));
  }
  return { dispose() { for (const part of parts.splice(0)) part.dispose(); } };
}

/** Tells `tell(reduced)` whether whoever looks asked for less motion, now and at each change. */
export function followReducedMotion(browser, tell, onError) {
  const query = browser.matchMedia?.("(prefers-reduced-motion: reduce)");
  if (!query) return { dispose() {} };
  const say = () => { try { tell(query.matches); } catch (error) { onError(error); } };
  query.addEventListener?.("change", say);
  if (query.matches) say();
  return { dispose: () => query.removeEventListener?.("change", say) };
}
