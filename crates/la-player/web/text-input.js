/** UTF-16 DOM offsets <-> the runtime's UTF-8 grapheme-boundary contract. */
export function utf8Offset(text, offset) {
  if (!Number.isInteger(offset) || offset < 0 || offset > text.length) {
    throw new RangeError("DOM selection offset is out of range");
  }
  if (offset && offset < text.length &&
      /[\uD800-\uDBFF]/u.test(text[offset - 1]) && /[\uDC00-\uDFFF]/u.test(text[offset])) {
    throw new RangeError("DOM selection splits a surrogate pair");
  }
  return new TextEncoder().encode(text.slice(0, offset)).length;
}

export function utf16Offset(text, offset) {
  let bytes = 0;
  let units = 0;
  for (const character of text) {
    if (bytes === offset) return units;
    bytes += new TextEncoder().encode(character).length;
    units += character.length;
  }
  if (bytes === offset) return units;
  throw new RangeError("runtime selection is not a UTF-8 boundary");
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function selection(field) {
  const boundaries = [...graphemes.segment(field.value)].map(part => part.index);
  boundaries.push(field.value.length);
  const floor = at => boundaries.findLast(boundary => boundary <= at) ?? 0;
  const ceil = at => boundaries.find(boundary => boundary >= at) ?? field.value.length;
  // Native selection APIs can land inside combining/ZWJ clusters. A caret
  // rounds forward; a range expands to contain whole graphemes.
  const start = utf8Offset(field.value, field.selectionStart === field.selectionEnd
    ? ceil(field.selectionStart) : floor(field.selectionStart));
  const end = utf8Offset(field.value, ceil(field.selectionEnd));
  return field.selectionDirection === "backward" ? [end, start] : [start, end];
}

/** Bind an existing native input/textarea; do not forward its keys to the
 * canvas too. `run` is the host's script/error boundary. Errors are deliberately
 * propagated, never converted into lost input. Call sync after external edits. */
export function bindTextInput(field, player, { run = fn => fn(), changed = () => {}, id } = {}) {
  const listeners = [];
  let composing = false;
  let cancelled = false;
  let syncing = false;
  let disposed = false;
  let compositionId = null;
  let ended = null;
  const labelled = field.hasAttribute("aria-label") || field.hasAttribute("aria-labelledby") || field.labels?.length > 0;
  const stateOf = () => {
    const state = JSON.parse(player.text_state());
    return state && (id === undefined || state.id === id) ? state : null;
  };
  const listen = (name, handler, target = field) => {
    const listener = event => {
      if (!disposed) run(() => { if (!disposed) handler(event); });
    };
    target.addEventListener(name, listener);
    listeners.push(() => target.removeEventListener(name, listener));
  };
  const sync = () => {
    if (disposed) return null;
    const state = stateOf();
    if (composing && (!state?.composing || state.id !== compositionId)) cancelled = true;
    if (!state) return null;
    if (!labelled) field.setAttribute("aria-label", state.id || "Scene text field");
    field.setAttribute("aria-multiline", String(state.multiline));
    // Never rewrite the DOM preedit: Chromium owns its composition range.
    if (composing && !cancelled) return state;
    syncing = true;
    try {
      if (field.value !== state.text) field.value = state.text;
      const anchor = utf16Offset(state.text, state.anchor);
      const focus = utf16Offset(state.text, state.focus);
      const start = Math.min(anchor, focus), end = Math.max(anchor, focus);
      const direction = anchor > focus ? "backward" : "forward";
      if (field.selectionStart !== start || field.selectionEnd !== end ||
          (start !== end && field.selectionDirection !== direction)) {
        field.setSelectionRange(start, end, direction);
      }
    } finally { syncing = false; }
    return state;
  };
  const select = () => {
    if (syncing || composing) return;
    const state = stateOf();
    if (state && field.value === state.text) {
      const [anchor, focus] = selection(field);
      if (anchor !== state.anchor || focus !== state.focus) {
        player.set_text_selection(anchor, focus);
        changed();
      }
      sync();
    }
  };
  const commit = () => {
    if (syncing || composing) return false;
    let state = stateOf();
    if (!state && id !== undefined) {
      player.focus_text(id);
      state = stateOf();
    }
    if (!state || field.value === state.text) return false;
    const [anchor, focus] = selection(field);
    player.replace_text(field.value, anchor, focus);
    changed();
    sync();
    return true;
  };
  listen("focus", () => {
    if (id !== undefined) player.focus_text(id);
    sync();
    changed();
  });
  listen("select", select);
  listen("keyup", select);
  listen("click", select);
  if (field.ownerDocument) listen("selectionchange", () => {
    if (field.getRootNode().activeElement === field) select();
  }, field.ownerDocument);
  listen("beforeinput", event => {
    if (!event.inputType?.includes("Composition")) ended = null;
    const state = stateOf();
    if (state && !state.multiline &&
        ["insertParagraph", "insertLineBreak"].includes(event.inputType)) event.preventDefault();
  });
  listen("input", event => {
    event.stopPropagation();
    if (composing || event.isComposing) {
      if (cancelled) sync();
      return;
    }
    const state = stateOf();
    if (!state) return;
    // Some engines send the final input BEFORE compositionend, others AFTER.
    // In both orders commit_composition is the sole committed-value write.
    if (ended && (event.inputType?.includes("Composition") || event.data === ended.data)) {
      ended = null;
      sync();
      return;
    }
    ended = null;
    if (!commit()) select();
  });
  listen("compositionstart", () => {
    const state = stateOf();
    if (!state || composing) return;
    ended = null;
    select();
    player.start_composition();
    composing = true;
    cancelled = false;
    compositionId = state.id;
  });
  listen("compositionupdate", event => {
    sync();
    if (composing && !cancelled) {
      player.update_composition(event.data);
      changed();
    }
  });
  listen("compositionend", event => {
    if (!composing) return;
    sync();
    if (!cancelled) {
      if (event.data) player.commit_composition(event.data);
      else player.cancel_composition();
    }
    ended = { data: event.data };
    composing = false;
    cancelled = false;
    compositionId = null;
    sync();
    changed();
  });
  listen("keydown", event => {
    event.stopPropagation();
    ended = null;
    const state = stateOf();
    if (!state) return;
    if (event.key === "Escape" && composing) {
      player.cancel_composition();
      cancelled = true;
      event.preventDefault();
      sync();
      changed();
    }
    if (composing || event.isComposing || event.keyCode === 229) return;
    const command = event.ctrlKey || event.metaKey;
    if (!event.altKey && (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown",
      "Home", "End", "Backspace", "Delete", "Enter"].includes(event.key) ||
      (command && event.key.toLowerCase() === "a"))) {
      select();
      player.text_key(event.key, event.shiftKey, command);
      event.preventDefault();
      sync();
      changed();
    }
  });
  listen("keyup", event => event.stopPropagation());
  listen("blur", () => {
    commit();
    if (composing && !cancelled && stateOf()?.id === compositionId) player.cancel_composition();
    composing = false;
    cancelled = false;
    compositionId = null;
    ended = null;
    if (id !== undefined && stateOf()) player.focus_text("");
    sync();
    changed();
  });
  return { sync, dispose() {
    if (disposed) return;
    if (composing && !cancelled && stateOf()?.id === compositionId) player.cancel_composition();
    if (id !== undefined && stateOf()) player.focus_text("");
    disposed = true;
    for (const remove of listeners) remove();
  } };
}

/** Native keyboard/IME/accessibility surface for a canvas. The runtime still
 * paints caret/selection; the transparent native field supplies OS input.
 * Call sync after resize/external edits. Reuse, never recreate, this element. */
export function attachTextInput(canvas, player, options = {}) {
  const document = canvas.ownerDocument;
  const field = document.createElement("textarea");
  field.dataset.littleaTextInput = "";
  field.tabIndex = -1;
  field.autocomplete = "off";
  field.spellcheck = false;
  Object.assign(field.style, {
    position: "fixed", opacity: "0", pointerEvents: "none",
    width: "1px", height: "18px", padding: "0", border: "0",
  });
  field.hidden = true;
  document.body.append(field);
  const binding = bindTextInput(field, player, options);
  const run = options.run || (fn => fn());
  let disposed = false;
  const activeElement = () => {
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    return active;
  };
  const sync = (focus = false) => {
    if (disposed) return;
    const state = binding.sync();
    const semanticField = state && options.fieldForState?.(state);
    if (semanticField) {
      field.hidden = true;
      const active = activeElement();
      if (focus && (active === canvas || active === field || active === document.body)) {
        semanticField.focus({ preventScroll: true });
      }
      return;
    }
    field.hidden = !state;
    if (!state) {
      if (activeElement() === field) field.blur();
      return;
    }
    const rect = canvas.getBoundingClientRect();
    const [width, canvasHeight] = canvasLogicalSize(canvas, player);
    const [x, y, , height] = state.bounds;
    field.style.left = `${rect.left + x * rect.width / width}px`;
    field.style.top = `${rect.top + y * rect.height / canvasHeight}px`;
    field.style.height = `${Math.max(1, height * rect.height / canvasHeight)}px`;
    const active = activeElement();
    if (focus &&
        (active === canvas || active === field || active === document.body)) {
      if (active !== field) field.focus({ preventScroll: true });
    }
  };
  const pointer = event => {
    const focus = event.type === "pointerdown" || event.type === "pointerup" || event.type === "focus";
    // Otherwise the compatibility mousedown refocuses the canvas after we
    // move focus to its IME proxy.
    if (event.type === "pointerdown") run(() => {
      if (!disposed && JSON.parse(player.text_state())) event.preventDefault();
    });
    queueMicrotask(() => { if (!disposed) run(() => sync(focus)); });
  };
  const deactivate = () => {
    if (!disposed) run(() => {
      if (disposed) return;
      player.focus_text("");
      sync();
      options.changed?.();
    });
  };
  const blur = event => {
    if (event.relatedTarget === canvas || event.relatedTarget === field) return;
    // relatedTarget is retargeted to a shadow host when the canvas is inside
    // <little-a>. Inspect the final deep focus, not that retargeted element.
    queueMicrotask(() => {
      if (!disposed && activeElement() !== canvas && activeElement() !== field &&
          !activeElement()?.closest?.("[data-littlea-semantics]")) deactivate();
    });
  };
  const refresh = () => { if (!disposed) run(() => sync()); };
  const window = document.defaultView;
  const observer = window.ResizeObserver ? new window.ResizeObserver(refresh) : null;
  observer?.observe(canvas);
  field.addEventListener("blur", blur);
  canvas.addEventListener("blur", blur);
  for (const name of ["pointerdown", "pointermove", "pointerup", "focus"]) canvas.addEventListener(name, pointer);
  window.addEventListener("resize", refresh);
  window.addEventListener("scroll", refresh, true);
  window.addEventListener("blur", deactivate);
  window.addEventListener("pagehide", deactivate);
  window.addEventListener("pageshow", refresh);
  return {
    field, sync,
    dispose() {
      if (disposed) return;
      binding.dispose();
      disposed = true;
      player.focus_text("");
      observer?.disconnect();
      field.removeEventListener("blur", blur);
      canvas.removeEventListener("blur", blur);
      for (const name of ["pointerdown", "pointermove", "pointerup", "focus"]) canvas.removeEventListener(name, pointer);
      window.removeEventListener("resize", refresh);
      window.removeEventListener("scroll", refresh, true);
      window.removeEventListener("blur", deactivate);
      window.removeEventListener("pagehide", deactivate);
      window.removeEventListener("pageshow", refresh);
      field.remove();
    },
  };
}
import { canvasLogicalSize } from "./canvas-resize.js";
