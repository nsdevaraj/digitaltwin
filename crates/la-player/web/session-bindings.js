import { attachAccessibility } from "./accessibility.js";
import { canvasLogicalSize, observeCanvasResize } from "./canvas-resize.js";
import { createGamepadInput } from "./gamepad-input.js";
import { forwardsKeyDown, keySlot } from "./key-codes.js";
import { attachPointerInput } from "./pointer-input.js";
import { INVALIDATION_CODES } from "./session-state.js";
import { attachTextInput } from "./text-input.js";
import { attachTouchInput } from "./touch-input.js";
import { attachWheelInput, followReducedMotion } from "./wheel-input.js";

/**
 * The slot a `KeyboardEvent` holds on this host, or `null` when the shared
 * table does not name it — which is what lets the `keydown` listener below drop
 * the key instead of holding it. Exported so `key-table.test.mjs` runs the
 * shared fixture through the same function the listener calls; a list of key
 * names written out again here is what that fixture fails on.
 */
export const scriptKeySlot = (event) => keySlot(event ?? {});
// Which keys this host takes off the page is its own policy, not the table's:
// the table names 106 keys, and swallowing every one of them ate `Tab`,
// `Escape` and `F5` from the host page whenever the canvas held focus (S13-32).
// Only these scroll or navigate a page out from under a scene. Named by `code`,
// with the slot read back through the table the way `scenes/demos/la-embed.js`
// states its own set. Every slot the table names is still held, whatever this
// set says.
const TAKES_DEFAULT_SLOTS = new Set(
  ["ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown", "Space"].map((code) => scriptKeySlot({ code })),
);

const ACCESSIBLE_TEXT_EDITS = ["set_text_selection", "replace_text", "start_composition", "update_composition",
  "commit_composition", "cancel_composition", "text_key", "focus_text"];

/**
 * The parts of a page a session can follow. A session starts with none of them,
 * and each is one call that its host makes or leaves out. `bound` is where the
 * session finds what was attached: it syncs, releases and disposes those parts.
 */
export function createSessionBindings(canvas, browser, bound, {
  session, player, ledger, on, action, schedule, pause, fail, report, usable, held, pointer, touches, gamepadButtons, gamepadAxes, hears,
}) {
  // DOM text editing sends every event, and every scroll or resize that only
  // moves its IME proxy, through the session. An edit is input and settles;
  // the repositioning reads the caret and changes nothing.
  let edited = false;
  const textPlayer = new Proxy(player, { get(target, name) {
    return (...args) => {
      if (name !== "text_state" && !(name === "focus_text" && args[0] === "" && JSON.parse(player.text_state()) === null)) {
        ledger.invalidate("DOM text editing is not yet replayable", INVALIDATION_CODES.DOM_TEXT_EDITING);
        edited = true;
      }
      return target[name](...args);
    };
  } });
  const runText = (fn) => action(fn, () => { const settles = edited; edited = false; return settles; });

  return {
    /** Pause while the page is hidden. A blurred window pauses too, unless
     * `pauseOnBlur` is false, and then only lets go of what was held. */
    page({ pauseOnBlur = true } = {}) {
      bound.pausesOnBlur = pauseOnBlur;
      on(browser, "blur", () => {
        if (pauseOnBlur) pause();
        else {
          for (const code of [...held]) session.setKey(code, false);
          if (pointer.down) { bound.pointer?.dropCapture(); session.cancelPointer(); }
        }
      });
      const page = canvas.ownerDocument;
      if (page) on(page, "visibilitychange", () => { if (page.hidden) pause(); });
    },
    textInput() {
      bound.text = attachTextInput(canvas, textPlayer, { run: runText, fieldForState: (state) => bound.accessibility?.fieldForState(state) });
    },
    accessibility() {
      bound.accessibility = attachAccessibility(canvas, {
        semantic_revision: () => player.semantic_revision?.(),
        semantic_nodes: () => player.semantic_nodes(),
        semantic_delta: (since) => player.semantic_delta?.(since),
        semantic_hit: (x, y) => player.semantic_hit(x, y),
        stage_size: () => player.stage_size(),
        text_state: () => player.text_state(),
        ...Object.fromEntries(ACCESSIBLE_TEXT_EDITS.map((name) => [name, (...args) => textPlayer[name](...args)])),
      }, { run: runText, activate: session.semanticAction, onError: fail });
    },
    gamepad() {
      bound.gamepad = createGamepadInput(session, {
        readGamepads: browser.navigator?.getGamepads?.bind(browser.navigator),
        initialButtons: Array.from({ length: 64 }, (_, index) => gamepadButtons.has(index)),
        initialAxes: Array.from({ length: 16 }, (_, index) => gamepadAxes.get(index) ?? 0),
      });
      // The two events that can give a paused session a controller to read.
      on(browser, "gamepadconnected", schedule);
      on(browser, "focus", schedule);
    },
    touch() {
      // An over-cap contact is reported and dropped (`report`, as the media host's
      // voice cap does), not failed: the session keeps the contacts it already has.
      bound.touch = attachTouchInput(canvas, session, { onError: fail, onRefuse: report, initialContacts: touches });
    },
    /** A wheel, a pinch on a pad and a drag with the right button, for a script with an
     * `onWheel`, and the fingers. For any other scene the page keeps them all. */
    wheel() {
      if (!hears("onWheel")) return;
      bound.wheel = attachWheelInput(canvas, {
        stageSize: () => canvasLogicalSize(canvas, player), active: usable, onError: fail, browser,
        move: (...args) => session.call("onWheel", ...args),
      });
    },
    /** The wish for less motion, for a script with an `onReducedMotion`. It is only told: a
     * scene's own clips are the scene's, and `set_reduced_motion` would stop all of them. */
    reducedMotion() {
      if (!hears("onReducedMotion")) return;
      bound.motion = followReducedMotion(browser, (reduced) => {
        if (usable()) session.call("onReducedMotion", reduced ? 1 : 0);
      }, fail);
    },
    canvasResize() {
      bound.resize = observeCanvasResize(canvas, player, {
        // A resized backing buffer needs its frame redrawn; the stage did not change.
        resize: session.resize, present: () => action(() => {}, () => false), onError: report,
      });
      bound.resize.sync();
    },
    pointerAndKeys() {
      const point = (event, down) => {
        const bounds = canvas.getBoundingClientRect();
        const [width, height] = canvasLogicalSize(canvas, player);
        if (bounds.width > 0 && bounds.height > 0) session.setPointer(
          (event.clientX - bounds.left) * width / bounds.width,
          (event.clientY - bounds.top) * height / bounds.height, down,
        );
      };
      // Input reaches the scene whether or not the clock is running: a paused
      // session still redraws the frame a press, hover or drag changed, and
      // only the passing of time is suspended.
      bound.pointer = attachPointerInput(canvas, {
        press: (event) => point(event, true),
        drag: (event) => point(event, true),
        hover: (event) => point(event, false),
        release: (event) => point(event, false),
        cancel: () => { if (usable()) session.cancelPointer(); },
        leave: () => { if (usable()) session.setPointer(-1, -1, false); },
        onError: fail,
      });
      // A paused session keeps the scene's keys: the press reaches listeners
      // and LittleScript, and the redraw shows it without advancing the clock.
      on(canvas, "keydown", (event) => {
        if (!forwardsKeyDown(event)) return;
        const code = scriptKeySlot(event);
        if (code === null) return;
        if (TAKES_DEFAULT_SLOTS.has(code)) event.preventDefault();
        session.setKey(code, true);
      });
      // Tab can move focus into a textbox whose keyup handler stops propagation.
      on(browser, "keyup", (event) => {
        const code = scriptKeySlot(event);
        if (code !== null && held.has(code)) session.setKey(code, false);
      }, true);
    },
  };
}
