import { SNAPSHOT_LIMITS } from "./session-state.js";

/** Independent contact tracking for LittleScript's onTouch callback. */
export function attachTouchInput(canvas, session, { onError, onRefuse = onError, initialContacts = [] }) {
  const contacts = new Map(initialContacts);
  const removers = [];

  function point(event) {
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) throw new Error("Touch input requires a visible canvas.");
    const [width, height] = session.player.stage_size();
    return {
      x: (event.clientX - rect.left) * width / rect.width,
      y: (event.clientY - rect.top) * height / rect.height,
    };
  }

  function release(id) {
    const contact = contacts.get(id);
    if (!contact) return;
    contacts.delete(id);
    if (canvas.hasPointerCapture?.(id)) canvas.releasePointerCapture(id);
    if (!session.failed && !session.disposed) session.setTouch(id, contact.x, contact.y, false);
  }

  function listen(name, callback) {
    const listener = (event) => {
      if (session.failed || session.disposed) return;
      try { callback(event); } catch (error) { onError(error); }
    };
    canvas.addEventListener(name, listener);
    removers.push(() => canvas.removeEventListener(name, listener));
  }

  // Touch contacts reach a paused scene too: pausing suspends the clock, not
  // the scene's own input. The Session redraws without advancing time.
  listen("pointerdown", (event) => {
    if (event.pointerType !== "touch") return;
    // An over-cap contact is refused on its own, the way the audio voice cap
    // degrades: the contacts already held stay live and the session keeps running.
    if (!contacts.has(event.pointerId) && contacts.size >= SNAPSHOT_LIMITS.touches) {
      onRefuse(new Error(`At most ${SNAPSHOT_LIMITS.touches} simultaneous touch contacts are supported.`));
      return;
    }
    const contact = point(event);
    session.setTouch(event.pointerId, contact.x, contact.y, true);
    contacts.set(event.pointerId, contact);
    canvas.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  listen("pointermove", (event) => {
    if (!contacts.has(event.pointerId)) return;
    const contact = point(event);
    session.setTouch(event.pointerId, contact.x, contact.y, true);
    contacts.set(event.pointerId, contact);
  });
  for (const name of ["pointerup", "pointercancel", "lostpointercapture"]) {
    listen(name, (event) => release(event.pointerId));
  }

  function reset() {
    for (const id of contacts.keys()) release(id);
  }

  function clear() {
    const ids = [...contacts.keys()];
    contacts.clear();
    for (const id of ids) if (canvas.hasPointerCapture?.(id)) canvas.releasePointerCapture(id);
  }

  return {
    reset, clear,
    dispose() {
      reset();
      for (const remove of removers.splice(0)) remove();
    },
  };
}
