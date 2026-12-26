const densityWarnings = new WeakMap();
const hostRatios = new WeakMap();

/** The most backing pixels a canvas side may have, and the densest ratio a canvas is drawn at. */
export const MAX_BACKING_PIXELS = 4096;
export const MAX_PIXEL_RATIO = 4;

/**
 * Give one canvas a pixel ratio of its host's choosing instead of the window's
 * (`null` hands it back). An authoring host emulating a device uses this: the
 * backing buffer follows the ratio, and the stage stays in logical pixels.
 */
export function setCanvasPixelRatio(canvas, ratio) {
  if (ratio === null) {
    hostRatios.delete(canvas);
    return;
  }
  if (typeof ratio !== "number" || !Number.isFinite(ratio) || ratio <= 0 || ratio > MAX_PIXEL_RATIO) {
    throw new RangeError(`A host canvas pixel ratio must be a number above 0 and at most ${MAX_PIXEL_RATIO}`);
  }
  hostRatios.set(canvas, ratio);
}

function resolution(canvas, player, width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) ||
      width < 1 || height < 1 || width > 4096 || height > 4096) {
    throw new RangeError("Canvas stage dimensions must be integers between 1 and 4096 CSS pixels");
  }
  const requested = hostRatios.get(canvas) ?? canvas.ownerDocument?.defaultView?.devicePixelRatio ?? 1;
  if (!Number.isFinite(requested) || requested <= 0) throw new RangeError("Invalid canvas device pixel ratio");
  const supported = typeof player.setPixelRatio === "function" && typeof player.pixelRatio === "function";
  const limit = Math.min(requested, MAX_PIXEL_RATIO, MAX_BACKING_PIXELS / width, MAX_BACKING_PIXELS / height);
  const ratio = supported ? Math.fround(limit) : 1;
  if (ratio <= 0) throw new RangeError("Canvas device pixel ratio is too small");
  return {
    ratio, width: Math.max(1, Math.round(width * ratio)), height: Math.max(1, Math.round(height * ratio)), supported,
    warning: !supported && requested !== 1
      ? "LittleA: this custom/older Player retains 1x rendering; update the Player for high-DPI text."
      : supported && limit < requested
        ? `LittleA: canvas pixel ratio capped at ${ratio} to retain the 4096-pixel backing-store limit.` : null,
  };
}

function applyResolution(canvas, player, plan) {
  const changed = canvas.width !== plan.width || canvas.height !== plan.height ||
    (plan.supported && player.pixelRatio() !== plan.ratio);
  if (changed) {
    if (plan.supported) player.setPixelRatio(plan.ratio);
    if (canvas.width !== plan.width) canvas.width = plan.width;
    if (canvas.height !== plan.height) canvas.height = plan.height;
  }
  if (plan.warning !== densityWarnings.get(canvas)) {
    densityWarnings.set(canvas, plan.warning);
    if (plan.warning) console.warn(plan.warning);
  }
  return changed;
}

/** Canvas/input coordinates stay logical even when the backing store is denser. */
export function canvasLogicalSize(canvas, player) {
  const ratio = player?.pixelRatio?.() ?? 1;
  return [canvas.width / ratio, canvas.height / ratio];
}

/** Update presentation pixels only; never resize layout or dispatch script callbacks. */
export function resizeCanvasBuffer(canvas, player, width, height) {
  return applyResolution(canvas, player, resolution(canvas, player, width, height));
}

/** Resize the native stage in CSS pixels, then choose bounded presentation density. */
export function resizeCanvas(canvas, player, width, height, script) {
  const plan = resolution(canvas, player, width, height);
  const [previousWidth, previousHeight] = player.stage_size?.() ?? [canvas.width, canvas.height];
  player.resize(width, height);
  applyResolution(canvas, player, plan);
  const [nextWidth, nextHeight] = player.stage_size?.() ?? [width, height];
  if ((previousWidth !== nextWidth || previousHeight !== nextHeight) &&
      typeof script?.instance.exports.onResize === "function") script.call("onResize");
  script?.flush();
}

/**
 * Whether the canvas is laid out: attached, and not `display: none` in itself or
 * an ancestor. A scene stack hides the canvas of a scene it covers, and input
 * that no DOM event routes (a controller, a pointer lock) asks this first.
 */
export const canvasDisplayed = (canvas) => canvas.isConnected !== false && canvas.getClientRects?.().length !== 0;

/**
 * Opt-in DOM sizing for a loaded native Player. Legacy Players without
 * responsive() are fixed. Call after script setup/snapshot replay, before paint.
 * The host owns render/journaling through resize(width, height).
 */
export function observeCanvasResize(canvas, player, {
  resize = (width, height) => { resizeCanvas(canvas, player, width, height); player.render(); },
  present = () => player.render(),
  onError = console.error,
} = {}) {
  const browser = canvas.ownerDocument?.defaultView;
  if (player.responsive?.() !== true || !browser?.ResizeObserver) {
    return { sync() {}, dispose() {} };
  }
  let disposed = false, frame = 0, rejected = null;
  const [authoredWidth, authoredHeight] = player.stage_size();
  const properties = ["contain", "contain-intrinsic-size", "aspect-ratio"];
  const previous = properties.map((name) => [name, canvas.style.getPropertyValue(name), canvas.style.getPropertyPriority(name)]);
  const style = browser.getComputedStyle(canvas);
  // Canvas backing dimensions otherwise feed its intrinsic CSS dimensions,
  // creating a resize/rounding loop under max-width or auto-height rules.
  if (style.contain !== "strict" && !style.contain.split(" ").includes("size")) {
    canvas.style.setProperty("contain", `${style.contain === "none" ? "" : style.contain} size`.trim());
  }
  canvas.style.setProperty("contain-intrinsic-size", `${authoredWidth}px ${authoredHeight}px`);
  if (style.aspectRatio.startsWith("auto")) canvas.style.setProperty("aspect-ratio", `${authoredWidth} / ${authoredHeight}`);
  const sync = () => {
    if (disposed || !canvas.isConnected || !canvas.getClientRects().length) return;
    const css = browser.getComputedStyle(canvas);
    const edge = (names) => names.reduce((total, name) => total + (parseFloat(css[name]) || 0), 0);
    const borderBox = css.boxSizing === "border-box";
    const width = parseFloat(css.width) - (borderBox ? edge(["paddingLeft", "paddingRight", "borderLeftWidth", "borderRightWidth"]) : 0);
    const height = parseFloat(css.height) - (borderBox ? edge(["paddingTop", "paddingBottom", "borderTopWidth", "borderBottomWidth"]) : 0);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;
    if (width > 4096 || height > 4096) {
      const key = `${width},${height}`;
      if (rejected !== key) {
        rejected = key;
        onError(new RangeError("Canvas CSS content size exceeds the native 4096-pixel stage limit"));
      }
      return;
    }
    rejected = null;
    const w = Math.round(width), h = Math.round(height);
    if (w < 1 || h < 1) return;
    const [currentWidth, currentHeight] = player.stage_size();
    if (w !== currentWidth || h !== currentHeight) resize(w, h);
    if (disposed) return;
    if (resizeCanvasBuffer(canvas, player, w, h)) present();
  };
  const schedule = () => {
    if (disposed || frame) return;
    frame = browser.requestAnimationFrame(() => {
      frame = 0;
      try { sync(); } catch (error) { onError(error); }
    });
  };
  const observer = new browser.ResizeObserver(schedule);
  const devicePixels = browser.ResizeObserverEntry &&
    "devicePixelContentBoxSize" in browser.ResizeObserverEntry.prototype;
  observer.observe(canvas, { box: devicePixels ? "device-pixel-content-box" : "content-box" });
  let media, densityChanged;
  const watchDensity = () => {
    if (media?.removeEventListener) media.removeEventListener("change", densityChanged);
    else media?.removeListener?.(densityChanged);
    if (typeof browser.matchMedia !== "function") return;
    media = browser.matchMedia(`(resolution: ${browser.devicePixelRatio ?? 1}dppx)`);
    densityChanged = () => { if (!disposed) { watchDensity(); schedule(); } };
    if (media.addEventListener) media.addEventListener("change", densityChanged);
    else media.addListener?.(densityChanged);
  };
  watchDensity();
  return {
    sync,
    dispose() {
      if (disposed) return;
      disposed = true;
      observer.disconnect();
      if (media?.removeEventListener) media.removeEventListener("change", densityChanged);
      else media?.removeListener?.(densityChanged);
      browser.cancelAnimationFrame(frame);
      frame = 0;
      for (const [name, value, priority] of previous) {
        if (value) canvas.style.setProperty(name, value, priority);
        else canvas.style.removeProperty(name);
      }
    },
  };
}
