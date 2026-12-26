import { bindTextInput } from "./text-input.js";

const interactive = new Set(["button", "checkbox", "radio", "slider", "spinbutton", "textbox", "combobox", "listbox", "tablist", "radiogroup"]);
// Regions a reader can act on but cannot press: a dialog is left, a viewport is
// moved. They join the tab order because a gesture with no focusable target is a
// gesture nobody can make, and the pointer cannot land on a pane whose children
// are all decoration.
const regions = new Set(["dialog", "region"]);
const reachable = (role) => interactive.has(role) || regions.has(role);
// Choice widgets own one child per option, so a reader hears which one is selected.
const OPTION_ROLES = { listbox: "option", tablist: "tab", radiogroup: "radio" };
// The key a region answers, and the gesture it means. A dialog takes only Escape:
// its contents are already in the tree, so the only thing the container itself can
// do is go away.
const REGION_KEYS = {
  dialog: { Escape: "dismiss" },
  region: {
    PageDown: "scroll-down", PageUp: "scroll-up",
    ArrowDown: "scroll-down", ArrowUp: "scroll-up",
    ArrowLeft: "scroll-left", ArrowRight: "scroll-right",
  },
};
const SCROLL_AXIS = {
  "scroll-up": "vertical", "scroll-down": "vertical",
  "scroll-left": "horizontal", "scroll-right": "horizontal",
};
// A pane authored `axes="vertical"` has no left to offer. The engine refuses it,
// but in the mirror a refusal is an engine error rather than a shrug, so the
// announcement's axes decide which keys exist at all.
function regionKey(node, key) {
  const operation = REGION_KEYS[node.role]?.[key];
  if (!operation) return null;
  const axis = SCROLL_AXIS[operation];
  return axis === undefined || node.state?.[axis] ? operation : null;
}
const attachmentObservers = new WeakMap();
let mirrors = 0;

function watchAttachment(canvas, notify) {
  const document = canvas.ownerDocument;
  let state = attachmentObservers.get(document);
  if (!state) {
    const waiting = new Set();
    const observer = new document.defaultView.MutationObserver(() => {
      try {
        for (const entry of [...waiting]) {
          if (!entry.canvas.isConnected) continue;
          waiting.delete(entry);
          entry.notify();
        }
      } finally {
        if (!waiting.size) {
          observer.disconnect();
          if (attachmentObservers.get(document)?.observer === observer) attachmentObservers.delete(document);
        }
      }
    });
    state = { waiting, observer };
    attachmentObservers.set(document, state);
    observer.observe(document, { childList: true, subtree: true });
  }
  const entry = { canvas, notify };
  state.waiting.add(entry);
  return () => {
    state.waiting.delete(entry);
    if (!state.waiting.size) {
      state.observer.disconnect();
      if (attachmentObservers.get(document) === state) attachmentObservers.delete(document);
    }
  };
}

/** DOM semantics mirror native state; all edits and activation return to core.
 * Mirrors are offscreen until focused, when an outline identifies the canvas
 * control. Native scene drawing remains the sole visible widget renderer. */
export function attachAccessibility(canvas, player, { run, activate, onError }) {
  const document = canvas.ownerDocument;
  const browser = document.defaultView;
  const root = document.createElement("div");
  root.dataset.littleaSemantics = "";
  root.setAttribute("role", "group");
  root.setAttribute("aria-label", canvas.getAttribute("aria-label") || "LittleA scene");
  root.style.cssText = "position:relative;width:0;height:0;z-index:2147483646";
  canvas.insertAdjacentElement("afterend", root);
  // Detached scene candidates are inserted later by their owner.
  const entries = new Map();
  const prefix = `littlea-semantics-${++mirrors}`;
  // A focused mirror whose node vanished: focus moves to its nearest neighbour.
  let refocus = null;
  let disposed = false, syncing = false;
  let semanticRevision, serializedNodes, layoutDirty = true, focusedEntry = null;
  let movedHandles = null;
  let connected = canvas.isConnected, hidden = canvas.hidden, parent = canvas.parentElement, stopWatchingAttachment;
  const oldTabIndex = canvas.getAttribute("tabindex");
  const oldRole = canvas.getAttribute("role");
  const oldHidden = canvas.getAttribute("aria-hidden");
  // A host that put the canvas in the tab order keeps it there: scene keys are
  // read from canvas keydown, and the mirrors only operate widgets. Only a
  // canvas outside the tab order is hidden from assistive technology.
  if (canvas.tabIndex < 0) {
    canvas.tabIndex = -1;
    canvas.setAttribute("aria-hidden", "true");
  }
  const invoke = (callback) => {
    if (disposed) return;
    try { callback(); } catch (error) { onError(error instanceof Error ? error : new Error(String(error))); }
  };
  // One reader's gesture, whose refusal is an answer rather than a fault: the last
  // page of a pane, an Escape with no dialog above it, a focus on a node the scene
  // has just hidden. The session leaves those on `error.code`, so everything else —
  // a disposed player, an operation this build does not know — still reaches
  // `onError` and fails the way a bug should.
  const attempt = (callback) => {
    if (disposed) return;
    try { callback(); }
    catch (error) {
      if (error?.code === "refused") return;
      onError(error instanceof Error ? error : new Error(String(error)));
    }
  };
  function layout() {
    const rect = canvas.getBoundingClientRect();
    const origin = root.getBoundingClientRect();
    const [sceneWidth, sceneHeight] = player.stage_size();
    return { rect, origin, sceneWidth, sceneHeight };
  }
  function position(entry, { rect, origin, sceneWidth, sceneHeight } = layout()) {
    const [x, y, width, height] = entry.node.bounds;
    const focused = document.activeElement === entry.element;
    // Real scroll-content coordinates let browser focus reveal the native
    // control through every enclosing scroll container, not a fixed proxy.
    Object.assign(entry.element.style, {
      left: `${rect.left - origin.left + x * rect.width / sceneWidth}px`,
      top: `${rect.top - origin.top + y * rect.height / sceneHeight}px`,
      width: `${Math.max(1, width * rect.width / sceneWidth)}px`,
      height: `${Math.max(1, height * rect.height / sceneHeight)}px`,
      clipPath: focused ? "none" : "inset(50%)",
      outline: focused ? "3px solid #4cc2ff" : "none", outlineOffset: "2px",
    });
  }
  function make(node) {
    const isText = node.role === "textbox";
    const isRegion = regions.has(node.role);
    const tag = isText
      ? "textarea"
      : (OPTION_ROLES[node.role] || isRegion) ? "div"
        : interactive.has(node.role) ? "button" : "span";
    const element = document.createElement(tag);
    element.dataset.nativeHandle = String(node.handle);
    element.style.cssText = "position:absolute;box-sizing:border-box;margin:0;padding:0;border:0;background:transparent;color:transparent;resize:none;overflow:hidden;pointer-events:none";
    if (node.role !== "text") element.setAttribute("role", node.role);
    // `aria-modal` is deliberately not claimed: it tells a reader the rest of the
    // page is inert, which is true of the scene behind the dialog and false of
    // everything outside the canvas.
    element.setAttribute("aria-label", node.label || node.id || node.role);
    if (element.tagName === "BUTTON") element.type = "button";
    if (reachable(node.role)) element.tabIndex = 0;
    const entry = { element, node, binding: null };
    element.addEventListener("focus", () => invoke(() => {
      focusedEntry = entry;
      // The mirror still places its outline when the scene declines the focus: the
      // reader is standing on this element either way, and a caret the page shows
      // but the tree refuses is a thing to read, not a thing to hide.
      attempt(() => activate(node.handle, "focus"));
      entry.binding?.sync();
      position(entry);
    }));
    element.addEventListener("blur", () => invoke(() => {
      if (focusedEntry === entry) focusedEntry = null;
      position(entry);
    }));
    if (isText) {
      // Focus is selected by the native handle above, including unnamed widgets.
      entry.binding = bindTextInput(element, player, { run, id: node.id || undefined });
    } else if (interactive.has(node.role)) {
      element.addEventListener("click", (event) => {
        event.preventDefault();
        if (["button", "checkbox", "radio", "combobox"].includes(entry.node.role)) {
          invoke(() => activate(node.handle, "activate"));
        }
      });
      element.addEventListener("keydown", (event) => {
        if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
        let operation, value = 0;
        if (["ArrowRight", "ArrowUp"].includes(event.key)) operation = "increment";
        else if (["ArrowLeft", "ArrowDown"].includes(event.key)) operation = "decrement";
        else if (["Home", "End"].includes(event.key)) {
          if (Object.hasOwn(entry.node.state ?? {}, "min")) {
            operation = "value";
            value = event.key === "Home" ? entry.node.state.min : entry.node.state.max;
          } else if (entry.node.state?.count) {
            operation = "select";
            value = event.key === "Home" ? 0 : entry.node.state.count - 1;
          }
        } else if (event.key === "Escape" && entry.node.role === "combobox" && entry.node.state?.expanded) operation = "activate";
        if (!operation || !["slider", "spinbutton", "combobox", "listbox", "tablist", "radiogroup"].includes(entry.node.role)) return;
        event.preventDefault();
        invoke(() => activate(node.handle, operation, value));
      });
    } else if (isRegion) {
      // A region has no value to set and nothing to press. Its two gestures are
      // leaving it and moving it, and both carry no distance: the pane measures
      // its own page, because a mirror that guessed one would be scrolling in CSS
      // pixels into a stage that is a different size. Arrow keys therefore page,
      // which is the difference between this and a DOM scroller that a reader
      // learns once and carries to every pane.
      element.addEventListener("keydown", (event) => {
        if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
        const operation = regionKey(entry.node, event.key);
        if (!operation) return;
        event.preventDefault();
        // Pressing past the last page, or Escape on a dialog the scene already
        // closed, is the reader reaching a dead end. The engine says so, the mirror
        // hears it and the session keeps playing.
        attempt(() => activate(node.handle, operation, 0));
      });
    }
    return entry;
  }
  function discard(handle, entry) {
    if (focusedEntry === entry || document.activeElement === entry.element) {
      focusedEntry = null;
      refocus ??= { index: [...root.children].indexOf(entry.element) };
    }
    entry.binding?.dispose(); entry.element.remove(); entries.delete(handle);
  }
  function restoreFocus() {
    const target = refocus;
    refocus = null;
    const active = document.activeElement;
    if (root.hidden || (active && active !== document.body && active !== root)) return;
    const children = [...root.children], tabbable = (element) => element.tabIndex >= 0;
    const next = target.element?.isConnected && tabbable(target.element) ? target.element
      : children.slice(target.index).find(tabbable) ?? children.slice(0, target.index).reverse().find(tabbable);
    if (next) { next.focus(); return; }
    root.tabIndex = -1;
    root.focus({ preventScroll: true });
  }
  function renderOptions(entry) {
    const { element, node } = entry, role = OPTION_ROLES[node.role];
    const labels = node.state?.options ?? [], selected = node.state?.selected ?? -1;
    const options = Array.from({ length: node.state?.count ?? labels.length }, (_, index) => {
      const option = document.createElement("div");
      option.id = `${prefix}-${node.handle}-${index}`;
      option.setAttribute("role", role);
      option.setAttribute(role === "radio" ? "aria-checked" : "aria-selected", String(index === selected));
      option.textContent = labels[index] || `Option ${index + 1}`;
      option.addEventListener("click", () => invoke(() => activate(node.handle, "select", index)));
      return option;
    });
    element.replaceChildren(...options);
    if (options[selected]) element.setAttribute("aria-activedescendant", options[selected].id);
    else element.removeAttribute("aria-activedescendant");
  }
  function applyNode(node, moved) {
    let entry = entries.get(node.handle), replaced = null;
    if (entry && entry.node.role !== node.role) {
      // Same widget, new role: keep its reading position and any focus.
      replaced = entry.element;
      const focused = focusedEntry === entry || document.activeElement === replaced;
      const anchor = replaced.nextSibling;
      discard(node.handle, entry);
      entry = make(node);
      root.insertBefore(entry.element, anchor);
      if (focused && reachable(node.role)) refocus = { element: entry.element };
      entries.set(node.handle, entry);
    }
    const isNew = !entry || replaced !== null;
    if (!entry) { entry = make(node); root.append(entry.element); entries.set(node.handle, entry); }
    const previous = entry.node;
    entry.node = node;
    const element = entry.element;
    const newLabel = node.label || node.id || node.role;
    if (isNew || previous.label !== node.label || previous.id !== node.id) {
      element.setAttribute("aria-label", newLabel);
      if (!entry.binding && !OPTION_ROLES[node.role] && node.role !== "combobox") element.textContent = node.label;
    }
    if (isNew || JSON.stringify(previous.state) !== JSON.stringify(node.state)) {
      if (["checkbox", "radio"].includes(node.role)) element.setAttribute("aria-checked", String(node.state.selected));
      if (["slider", "spinbutton"].includes(node.role)) {
        for (const [key, value] of Object.entries({ now: node.state.value, min: node.state.min, max: node.state.max })) {
          element.setAttribute(`aria-value${key}`, String(value));
        }
      }
      if (OPTION_ROLES[node.role]) renderOptions(entry);
      if (node.role === "combobox") {
        // A select-only combobox's value is its content: the selected option.
        element.textContent = node.state.options?.[node.state.selected] ?? "";
        element.setAttribute("aria-expanded", String(node.state.expanded));
      }
    }
    if (JSON.stringify(previous.bounds) !== JSON.stringify(node.bounds)) moved.add(node.handle);
  }
  /** Rebuild the mirror from a whole tree: entries follow its reading order. */
  function applyAll(nodes) {
    const active = new Set();
    const moved = new Set();
    for (const node of nodes) {
      active.add(node.handle);
      applyNode(node, moved);
    }
    for (const [handle, entry] of entries) if (!active.has(handle)) discard(handle, entry);
    movedHandles = moved;
  }
  function sync() {
    if (disposed || syncing) return;
    syncing = true;
    try {
      if (connected !== canvas.isConnected || hidden !== canvas.hidden || parent !== canvas.parentElement) {
        connected = canvas.isConnected; hidden = canvas.hidden; parent = canvas.parentElement;
        observeLayout();
        layoutDirty = true;
      }
      if (connected && canvas.nextElementSibling !== root) {
        canvas.insertAdjacentElement("afterend", root);
        layoutDirty = true;
      }
      const revision = player.semantic_revision?.();
      if (revision === undefined || serializedNodes === undefined) {
        const serialized = player.semantic_nodes();
        if (serialized !== serializedNodes) {
          applyAll(JSON.parse(serialized));
          serializedNodes = serialized;
        }
        semanticRevision = revision;
      } else if (revision !== semanticRevision) {
        if (typeof player.semantic_delta === "function") {
          // Only nodes that moved; the player sends the whole tree itself when
          // the set or order of announced nodes changed.
          const delta = JSON.parse(player.semantic_delta(semanticRevision));
          if (delta.full) applyAll(delta.nodes);
          else {
            const moved = new Set();
            for (const node of delta.nodes) applyNode(node, moved);
            movedHandles = moved;
          }
          // The native token may be a bigint; JSON numbers would never equal it.
          semanticRevision = revision;
        } else {
          const serialized = player.semantic_nodes();
          if (serialized !== serializedNodes) {
            applyAll(JSON.parse(serialized));
            serializedNodes = serialized;
          }
          semanticRevision = revision;
        }
      }
      focusedEntry?.binding?.sync();
      if (layoutDirty) {
        const unavailable = !connected || hidden || canvas.getClientRects().length === 0 || browser.getComputedStyle(canvas).display === "none";
        if (root.hidden !== unavailable) root.hidden = unavailable;
        const metrics = layout();
        for (const entry of entries.values()) {
          position(entry, metrics);
        }
        layoutDirty = false;
        movedHandles = null;
      } else if (movedHandles && movedHandles.size > 0) {
        const metrics = layout();
        for (const handle of movedHandles) {
          const entry = entries.get(handle);
          if (entry) position(entry, metrics);
        }
        movedHandles = null;
      }
      if (refocus) restoreFocus();
    } finally { syncing = false; }
  }
  const pointer = (event) => browser.queueMicrotask(() => invoke(() => {
    if (!event.isPrimary || disposed) return;
    const rect = canvas.getBoundingClientRect();
    const [width, height] = player.stage_size();
    const handle = player.semantic_hit((event.clientX - rect.left) * width / rect.width, (event.clientY - rect.top) * height / rect.height);
    const entry = entries.get(handle);
    // A pointer on a pane's bare content lands on the region, which is what a
    // keyboard reader then has to be able to reach to move it.
    if (entry && reachable(entry.node.role)) entry.element.focus({ preventScroll: true });
  }));
  const pointerDown = (event) => {
    if (!event.isPrimary || event.button !== 0) return;
    // Native input owns focus; compatibility mousedown must not reset it.
    canvas.focus({ preventScroll: true });
    event.preventDefault();
  };
  const reposition = () => { layoutDirty = true; invoke(sync); };
  const resize = browser.ResizeObserver ? new browser.ResizeObserver(reposition) : null;
  resize?.observe(canvas);
  const visibility = new browser.MutationObserver(reposition);
  function observeLayout() {
    visibility.disconnect();
    stopWatchingAttachment?.();
    stopWatchingAttachment = undefined;
    visibility.observe(canvas, { attributes: true, attributeFilter: ["hidden", "style", "class"] });
    if (!canvas.isConnected) stopWatchingAttachment = watchAttachment(canvas, reposition);
    for (let ancestor = canvas.parentElement; ancestor; ancestor = ancestor.parentElement) {
      visibility.observe(ancestor, { attributes: true, attributeFilter: ["hidden", "style", "class"], childList: true });
    }
  }
  observeLayout();
  canvas.addEventListener("pointerup", pointer);
  canvas.addEventListener("pointerdown", pointerDown, true);
  browser.addEventListener("resize", reposition);
  browser.addEventListener("scroll", reposition, true);
  sync();
  return {
    sync,
    fieldForState(state) {
      return [...entries.values()].find((entry) => entry.binding && (state.id
        ? entry.node.id === state.id
        : !entry.node.id && entry.node.bounds.every((value, index) => value === state.bounds[index])))?.element;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      resize?.disconnect(); visibility.disconnect();
      stopWatchingAttachment?.();
      canvas.removeEventListener("pointerup", pointer);
      canvas.removeEventListener("pointerdown", pointerDown, true);
      browser.removeEventListener("resize", reposition);
      browser.removeEventListener("scroll", reposition, true);
      for (const entry of entries.values()) entry.binding?.dispose();
      entries.clear(); root.remove();
      for (const [name, value] of [["tabindex", oldTabIndex], ["role", oldRole], ["aria-hidden", oldHidden]]) {
        if (value === null) canvas.removeAttribute(name); else canvas.setAttribute(name, value);
      }
    },
  };
}
