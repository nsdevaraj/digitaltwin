/**
 * The longest stream path a scene may name (`la_ir::live_source::MAX_STREAM_PATH`).
 */
export const MAX_STREAM_PATH = 128;

/**
 * Whether `path` names a stream on a granted media server: `live/` and then
 * one or more segments of ASCII letters, digits, ".", "_" and "-", none of
 * them "." or "..". The engine refuses any other path
 * (`la_ir::live_source::is_live_path`), and hosts and the media server check
 * it again before joining a path to a URL, so a scene can never name an
 * address of its own (ADR-058).
 */
export function isLivePath(path) {
  if (typeof path !== "string" || path.length > MAX_STREAM_PATH || !path.startsWith("live/")) return false;
  return path.slice("live/".length).split("/")
    .every((segment) => /^[A-Za-z0-9._-]+$/.test(segment) && segment !== "." && segment !== "..");
}
