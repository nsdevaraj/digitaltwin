import { canvasDisplayed, canvasLogicalSize } from "./canvas-resize.js";

/** Browser permission/ownership is deliberately separate from replayable input. */
export function createPointerLock(canvas, session, { granted = false, pointer, onError }) {
  const document = canvas.ownerDocument;
  const browser = document.defaultView;
  let disposed = false, owned = false, pending = null;
  const locked = () => owned && document.pointerLockElement === canvas;
  const supported = () => typeof canvas.requestPointerLock === "function" && typeof document.exitPointerLock === "function";
  const error = (message) => new Error(`Pointer lock: ${message}`);
  const exit = () => { if (document.pointerLockElement === canvas && owned) document.exitPointerLock(); };
  const settle = (request, failure) => {
    if (pending !== request) return;
    browser.clearTimeout(request.timer);
    pending = null;
    if (failure) request.cancelled = true;
    if (failure) request.reject(failure); else request.resolve();
    if (disposed) remove();
  };
  const cancel = () => {
    if (pending && !pending.cancelled) {
      pending.cancelled = true;
      pending.reject(error("request cancelled"));
    }
    exit();
  };
  const change = () => {
    if (document.pointerLockElement === canvas && pending) {
      owned = true;
      const request = pending;
      // A pause while the request was pending cancelled it (`suspend`); a session
      // that was already paused when it asked is entitled to the lock.
      if (request.cancelled || disposed || session.disposed) {
        exit();
        settle(request, error("request cancelled"));
        return;
      }
      try {
        const [width, height] = session.player.stage_size();
        session.setPointer(pointer.inside ? pointer.x : width / 2, pointer.inside ? pointer.y : height / 2, false);
        canvas.focus({ preventScroll: true });
        settle(request);
      } catch (failure) {
        exit();
        settle(request, failure);
        onError(failure);
      }
    } else if (owned && document.pointerLockElement !== canvas) {
      owned = false;
      // Escape or another browser unlock also clears keys, drags and contacts.
      // A paused session can hold the lock too, and its press has no release coming.
      if (!disposed && !session.disposed) session.pause();
    }
  };
  const denied = () => { if (pending) settle(pending, error("browser denied the request (a fresh user gesture and pointer-lock permission are required)")); };
  const run = (callback) => (event) => {
    // Pausing suspends time, not input: a locked pointer still moves a paused scene.
    if (!locked() || disposed) return;
    try { callback(event); } catch (failure) { cancel(); onError(failure); }
  };
  const move = run((event) => {
    if (!Number.isFinite(event.movementX) || !Number.isFinite(event.movementY)) {
      throw new TypeError("Pointer lock: expected finite relative movement");
    }
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const [width, height] = canvasLogicalSize(canvas, session.player);
    const x = pointer.x + event.movementX * width / rect.width;
    const y = pointer.y + event.movementY * height / rect.height;
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new TypeError("Pointer lock: expected finite scene coordinates");
    session.setPointer(
      Math.max(0, Math.min(width - 1, x)), Math.max(0, Math.min(height - 1, y)), pointer.down,
    );
  });
  const down = run((event) => { if (event.button === 0) session.setPointer(pointer.x, pointer.y, true); });
  const up = run((event) => { if (event.button === 0 && pointer.down) session.setPointer(pointer.x, pointer.y, false); });
  const pointerEvent = (event) => {
    if (!locked() || event.pointerType !== "mouse") return;
    // One mouse stream, not both PointerEvent and compatibility MouseEvent.
    // Frozen physical coordinates must not reach native hit/focus/IME mirrors.
    event.stopImmediatePropagation();
    if (event.type === "pointercancel") session.pause();
  };
  const keys = (event) => { if (event.key === "Escape" && (locked() || pending)) session.pause(); };
  const mouseListeners = [["mousemove", move], ["mousedown", down], ["mouseup", up], ["keydown", keys],
    ...["pointerdown", "pointermove", "pointerup", "pointercancel", "pointerleave", "lostpointercapture"].map((name) => [name, pointerEvent])];
  const remove = () => {
    document.removeEventListener("pointerlockchange", change);
    document.removeEventListener("pointerlockerror", denied);
  };
  if (granted) {
    document.addEventListener("pointerlockchange", change);
    document.addEventListener("pointerlockerror", denied);
    for (const [name, listener] of mouseListeners) document.addEventListener(name, listener, { capture: true });
  }
  return Object.freeze({
    get granted() { return granted; },
    get supported() { return supported(); },
    get locked() { return locked(); },
    request() {
      if (!granted) return Promise.reject(error("host grant is disabled"));
      if (disposed || session.disposed || session.failed) return Promise.reject(error("session is unavailable"));
      if (!supported()) return Promise.reject(error("unsupported by this browser"));
      if (locked()) return Promise.resolve();
      // A paused session may lock, but only a canvas the user can see: a scene
      // another one covers is paused and hidden, and must not take the pointer
      // from the scene on top.
      if (session.paused && !canvasDisplayed(canvas)) return Promise.reject(error("the canvas is not displayed"));
      if (pending || document.pointerLockElement) return Promise.reject(error("another request or lock is active"));
      let resolve, reject;
      const result = new Promise((yes, no) => { resolve = yes; reject = no; });
      const request = pending = { resolve, reject, cancelled: false };
      request.timer = browser.setTimeout(() => {
        // The legacy void API cannot abort a permission prompt. Keep its
        // cancelled request until the browser settles, so a late grant exits.
        request.cancelled = true;
        request.reject(error("request timed out"));
      }, 5000);
      try {
        // Invoke synchronously in the host's click/key handler: no lost gesture.
        const acquisition = canvas.requestPointerLock();
        if (acquisition?.then) acquisition.then(() => {
          if (document.pointerLockElement === canvas) {
            owned = true;
            if (request.cancelled || disposed) {
              exit();
              settle(request, error("request cancelled"));
            }
            else change();
          }
        }, (failure) => settle(request, error(`browser denied the request: ${failure?.message ?? failure}`)));
      } catch (failure) { settle(request, error(`browser denied the request: ${failure?.message ?? failure}`)); }
      return result;
    },
    release() {
      if (!granted) throw error("host grant is disabled");
      if (disposed || session.disposed) throw error("session is unavailable");
      if (!supported()) throw error("unsupported by this browser");
      if (locked() || pending) session.pause();
    },
    suspend: cancel,
    dispose() {
      if (disposed) return;
      disposed = true;
      cancel();
      for (const [name, listener] of mouseListeners) document.removeEventListener(name, listener, { capture: true });
      // Retain completion listeners only for a still-pending legacy void API.
      if (!pending) remove();
    },
  });
}
