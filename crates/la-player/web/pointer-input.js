/**
 * The one canvas-to-Player pointer binding: it owns which pointer holds the
 * press, its capture, and the rule that a platform cancel (`pointercancel`, a
 * lost capture) abandons the press instead of releasing it
 * (`Player::pointer_cancel`). A host maps the callbacks onto its own Player
 * calls, so the Web Player session, the exported page and play.html agree on
 * when a press begins, drags, ends and is cancelled.
 *
 * `active()` gates new presses and movement, not a release or a cancel: a
 * press that began before the host stopped accepting new ones (a lost WebGL
 * context, for example) must still be abandoned cleanly.
 * `pointer-input.test.mjs` pins the binding and
 * `lax-session-lifecycle.test.mjs` pins what a session makes of it.
 */
export function attachPointerInput(canvas, {
  press = () => {},
  drag = () => {},
  hover = () => {},
  release = () => {},
  cancel = () => {},
  leave = () => {},
  active = () => true,
  onError,
} = {}) {
  let pointerId = null;
  const listeners = [];
  const listen = (event, handler) => {
    const listener = (value) => {
      try { handler(value); } catch (error) {
        if (onError) onError(error); else throw error;
      }
    };
    canvas.addEventListener(event, listener);
    listeners.push(() => canvas.removeEventListener(event, listener));
  };
  listen("pointerdown", (event) => {
    if (pointerId !== null || (event.isPrimary === false && event.pointerType !== "")
        || (event.button !== undefined && event.button !== 0) || !active()) return;
    canvas.focus?.({ preventScroll: true });
    pointerId = event.pointerId;
    canvas.setPointerCapture?.(pointerId);
    press(event);
  });
  listen("pointermove", (event) => {
    if ((event.isPrimary === false && event.pointerType !== "") || !active()) return;
    if (pointerId === null) hover(event);
    else if (event.pointerId === pointerId) drag(event);
  });
  listen("pointerup", (event) => {
    if (event.pointerId !== pointerId) return;
    pointerId = null;
    release(event);
  });
  const abandoned = (event) => {
    if (event.pointerId !== pointerId) return;
    pointerId = null;
    cancel();
  };
  listen("pointercancel", abandoned);
  listen("lostpointercapture", abandoned);
  // A hover that leaves the canvas only moves the pointer off stage.
  listen("pointerleave", (event) => {
    if (pointerId === null && !(event.isPrimary === false && event.pointerType !== "")) leave();
  });
  return {
    get pointerId() { return pointerId; },
    /** Abandon the press the way the platform would, e.g. on a window blur. */
    cancelPress() {
      if (pointerId === null) return;
      pointerId = null;
      cancel();
    },
    /** Stop following the pressing pointer and hand its capture back. */
    dropCapture() {
      const captured = pointerId;
      pointerId = null;
      if (captured !== null && canvas.hasPointerCapture?.(captured)) canvas.releasePointerCapture(captured);
    },
    dispose() {
      listeners.splice(0).forEach((remove) => remove());
      pointerId = null;
    },
  };
}
