const MAX_BUTTONS = 64, MAX_AXES = 16;

/** Poll the first connected controller; the native input namespace is single-pad. */
export function createGamepadInput(session, {
  readGamepads = globalThis.navigator?.getGamepads?.bind(globalThis.navigator),
  initialButtons = [],
  initialAxes = [],
} = {}) {
  let active = null;
  let buttons = [...initialButtons];
  let axes = [...initialAxes];
  // Buttons the host released for the scene while they were still down.
  let spent = new Set();

  function clear() {
    active = null;
    buttons = [];
    axes = [];
    spent = new Set();
  }

  // The native input namespace is single-pad: the first connected controller is the one read.
  const primary = () => Array.from(readGamepads()).find((candidate) => candidate?.connected);

  /** Whether a controller is there to read, so a paused host knows to keep polling. */
  function connected() {
    return Boolean(readGamepads) && Boolean(primary());
  }

  /**
   * The host released the scene's buttons itself (a pause). Each one still down
   * is spent until it comes up, so one physical press reaches the scene as one
   * press and one release, the way a held key does. An axis is a level, not an
   * edge, so the next poll reports every stick still off centre again.
   */
  function releaseHeld() {
    spent = new Set(buttons.flatMap((pressed, index) => (pressed ? [index] : [])));
    axes = [];
  }

  function reset() {
    for (let index = 0; index < buttons.length; index++) {
      if (buttons[index]) session.setGamepadButton(index, false);
    }
    for (let index = 0; index < axes.length; index++) {
      if (axes[index] !== 0) session.setGamepadAxis(index, 0);
    }
    clear();
  }

  function poll() {
    if (!readGamepads) return;
    const pad = primary();
    if (!pad) {
      reset();
      return;
    }
    const identity = `${pad.index}:${pad.id}`;
    if (active !== identity) {
      if (active !== null) reset();
      active = identity;
    }
    const nextButtons = Array.from(pad.buttons).slice(0, MAX_BUTTONS).map((button) => button.pressed);
    const nextAxes = Array.from(pad.axes).slice(0, MAX_AXES);
    if (nextButtons.some((value) => typeof value !== "boolean")
        || nextAxes.some((value) => !Number.isFinite(value) || value < -1 || value > 1)) {
      throw new Error("Controller reported invalid button or axis data.");
    }
    for (let index = 0; index < Math.max(buttons.length, nextButtons.length); index++) {
      const pressed = nextButtons[index] ?? false;
      if (pressed === (buttons[index] ?? false)) continue;
      // A spent button can only be coming up, and the scene saw that release already.
      if (!spent.delete(index)) session.setGamepadButton(index, pressed);
    }
    for (let index = 0; index < Math.max(axes.length, nextAxes.length); index++) {
      const value = nextAxes[index] ?? 0;
      if (value !== (axes[index] ?? 0)) session.setGamepadAxis(index, value);
    }
    buttons = nextButtons;
    axes = nextAxes;
  }

  return { available: typeof readGamepads === "function", poll, reset, clear, connected, releaseHeld };
}
