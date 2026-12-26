// The checks a host runs on what it was handed before it loads a bundle: is
// the source a prepared file, and which runtime features this page cannot
// provide. The hosts that run them import them from here, so no two can part:
// the Web Player session and play.html, the React runtime (as
// `@littlea/player/load-checks.js`), `<little-a>` and the Editor's previews.

/**
 * What a page can tell for certain it cannot provide, as a declared table: the
 * name a compatibility manifest uses for the feature (CP01), and the test that
 * says this page lacks it. The Player refuses a stamped bundle that requires
 * one, with `error.code === "feature-unsupported"`, before playback rather than
 * at its first sound or worker. Only what the page can tell for certain: sound
 * plays through Web Audio, and a worker needs `Worker` unless the host passes a
 * `workerFactory`. `web/feature-gaps.test.mjs` drives these answers through
 * `browserFeatureGaps`, and la-player's `host_profile` test reads the names
 * here so one cannot be stated that the runtime does not know.
 */
export const BROWSER_FEATURE_CHECKS = Object.freeze([
  ["audio", (browser) => typeof (browser.AudioContext ?? browser.webkitAudioContext) !== "function"],
  ["workers", (browser, workerFactory) => workerFactory === undefined && typeof globalThis.Worker !== "function"],
]);

/** The names of the features this page lacks, in the order they are declared. */
export function browserFeatureGaps(browser, workerFactory) {
  return BROWSER_FEATURE_CHECKS.filter(([, lacks]) => lacks(browser, workerFactory)).map(([name]) => name);
}

export function isPreparedFile(value) {
  return value !== null && typeof value === "object" &&
    typeof value.clone === "function" && typeof value.sceneNames === "function" &&
    typeof value.revision === "function";
}
