export const FRAME_DRAIN_ORDER = Object.freeze([
  "broadcasts",
  "sounds",
  "openUrls",
  "imageFetches",
  "scriptExtensionFailures",
  "events",
  "machineReports",
  "componentLifecycle",
  "componentOutputs",
]);

const asError = (error) => error instanceof Error ? error : new Error(String(error));
const read = (value) => typeof value === "function" ? value() : value;
const current = (adapter) => read(adapter.runtime.state) ?? {};
const drain = (player, method, fallback = []) => {
  if (typeof player?.[method] !== "function") return fallback;
  return player[method]() ?? fallback;
};
const drainJson = (player, method) => {
  const text = typeof player?.[method] === "function" ? player[method]() : "[]";
  return JSON.parse(text ?? "[]");
};

function payload() {
  return {
    broadcasts: [],
    sounds: [],
    openUrls: [],
    imageFetches: [],
    scriptExtensionFailures: [],
    events: [],
    machineReports: [],
    componentLifecycle: [],
    componentOutputs: [],
    errors: [],
  };
}

function appendPayload(target, next) {
  for (const name of FRAME_DRAIN_ORDER) target[name].push(...next[name]);
  target.errors.push(...next.errors);
}

function drainAndDeliver(adapter, dt, frame, forceDrain = false, selectedDrains = null) {
  const { runtime, host = {} } = adapter;
  let state = current(adapter);
  const player = read(runtime.player);
  const media = read(runtime.media);

  const delayedError = typeof player?.delayed_action_error === "function"
    ? player.delayed_action_error()
    : null;
  if (delayedError) throw new Error(`Native delayed actions: ${delayedError}`);

  if (!state.replaying) {
    frame.broadcasts = drain(player, "drain_broadcast_requests");
    host.onBroadcasts?.(frame.broadcasts);
    if (runtime.shouldSyncMedia?.({ dt, state, frame }) !== false) {
      media?.sync?.(state.paused, dt);
    }
  }

  state = current(adapter);
  if (state.disposed) return;
  const needsHostSync = runtime.shouldDrainHostWork?.({ dt, state, player }) ??
    (typeof player?.needs_host_sync !== "function" || player.needs_host_sync() !== false);
  const drains = forceDrain || needsHostSync ? null : new Set(selectedDrains ?? []);
  const takes = (name) => drains === null || drains.has(name);
  if (drains?.size === 0) {
    host.receiveFrame?.(frame);
    return;
  }

  if (takes("sounds")) {
    frame.sounds = drain(player, "drain_sound_requests");
    if (!state.replaying) media?.soundRequests?.(frame.sounds);
  }

  // Drained while replaying too, like the sounds: a link the recording opened
  // must not wait for the first live frame.
  if (takes("openUrls")) frame.openUrls = drain(player, "drain_open_url_requests");

  if (!state.replaying) {
    for (const request of frame.openUrls) {
      try { host.openUrl?.(request); }
      catch (error) {
        const failure = asError(error);
        frame.errors.push(failure);
        host.report?.(failure);
      }
    }

    if (takes("imageFetches")) frame.imageFetches = drain(player, "drainImageFetchRequests");
    for (const request of frame.imageFetches) host.queueImageFetch?.(request);
  }

  if (takes("scriptExtensionFailures")) {
    frame.scriptExtensionFailures = drain(player, "drain_script_extension_failures");
  }
  for (const failure of frame.scriptExtensionFailures) {
    const error = new Error(`LittleA ${failure.extension} ${failure.name}: ${failure.message}`);
    frame.errors.push(error);
    if (host.onScriptExtensionFailure) host.onScriptExtensionFailure(failure, error);
    else host.report?.(error);
  }

  if (takes("events")) frame.events = drain(player, "drain_events");
  if (takes("machineReports")) frame.machineReports = drain(player, "drain_machine_reports");
  if (takes("componentLifecycle")) {
    frame.componentLifecycle = drainJson(player, "drain_component_lifecycle_json");
  }
  if (takes("componentOutputs")) {
    frame.componentOutputs = drainJson(player, "drain_component_outputs_json");
  }

  if (state.replaying) return;
  if (host.receiveFrame) {
    host.receiveFrame(frame);
    return;
  }
  for (const event of frame.componentLifecycle) {
    if (current(adapter).disposed) return;
    host.onComponentLifecycle?.(event);
  }
  for (const event of frame.events) {
    if (current(adapter).disposed) return;
    host.onEvent?.(event);
  }
  for (const report of frame.machineReports) {
    if (current(adapter).disposed) return;
    host.onMachineReport?.(report);
  }
  for (const event of frame.componentOutputs) {
    if (current(adapter).disposed) return;
    host.onComponentOutput?.(event);
  }
}

function finish(adapter, step, result) {
  const state = current(adapter);
  if (state.disposed || state.replaying) return;
  adapter.view?.render?.(step.forceRender === true, result);
  adapter.view?.syncTextInput?.();
  adapter.view?.syncAccessibility?.(result);
}

/**
 * Build a frame pump around one host adapter. The returned function's single
 * argument is a step: `pump({ dtSec })` for a clocked frame, or a step with a
 * custom `update` for an input/action. A result is data, including every
 * drained queue, never a second host-owned drain sequence.
 */
export function createFramePump(adapter) {
  if (!adapter?.runtime || typeof adapter.runtime.advance !== "function") {
    throw new TypeError("A frame pump needs a runtime.advance adapter");
  }

  return (step = {}) => {
    const dt = step.dtSec ?? 0;
    const notify = step.notify !== false;
    const clock = notify ? read(adapter.clock) : null;
    const started = clock?.now?.();
    const scriptBefore = read(adapter.runtime.script);
    const engineBefore = scriptBefore?.engineMs ?? 0;
    const update = step.update ?? adapter.runtime.advance;
    const value = update(dt);
    adapter.runtime.prepare?.(dt, value);
    const drainDt = step.drainDt ?? (
      update === adapter.runtime.advance && typeof value === "number" ? value : dt
    );
    const frame = payload();

    if (step.drain !== false && !current(adapter).disposed) {
      for (let pass = 0; pass < 32; pass++) {
        const next = pass === 0 ? frame : payload();
        const selected = adapter.runtime.selectedDrains?.(next) ??
          step.selectedDrains ?? null;
        drainAndDeliver(adapter, pass === 0 ? drainDt : 0, next,
          step.forceDrain === true, selected);
        if (pass > 0) appendPayload(frame, next);
        if (current(adapter).disposed || !adapter.runtime.repeatDrains?.(next)) break;
        if (pass === 31) throw new Error("Native frame did not settle within 32 drain passes");
      }
    }
    if (step.afterDrain !== false) adapter.runtime.afterDrain?.(frame, value);

    let timing;
    const updated = clock?.now?.();
    if (step.present !== false) finish(adapter, step, { value, payload: frame });
    const rendered = clock?.now?.();
    if (clock && started !== undefined && updated !== undefined && rendered !== undefined) {
      const script = read(adapter.runtime.script);
      const updateMs = updated - started;
      const engineMs = script ? script.engineMs - engineBefore : updateMs;
      timing = {
        dt,
        updateMs,
        scriptMs: script ? updateMs - engineMs : null,
        engineMs,
        renderMs: rendered - updated,
      };
    }
    if (step.present !== false && notify) {
      const state = current(adapter);
      if (!state.disposed && !state.replaying) adapter.onFrame?.(timing, frame);
    }
    return { value, payload: frame, timing };
  };
}
