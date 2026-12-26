// GENERATED — do not edit. Written by the `key_table_copies_are_current` test
// in `crates/la-ffi/src/script.rs`:
//   UPDATE_DOCS=1 cargo test -p la-ffi --lib key_table_copies
//
// The one KeyboardEvent -> held-key-slot table behind LittleScript's
// `la.keyDown(code)`. A `slot` is the legacy DOM keyCode, and no row has
// slot `0`: a key with no row — `Unidentified`, an IME `Dead` key, a media
// key — is held by no host, and `keyDown(0)` is false everywhere. This
// file is byte identical in each host package (`packages/desktop-player`,
// `crates/la-player/web`, `packages/react-runtime/src`); call `keySlot`
// rather than writing a list out again, and run `KEY_FIXTURE` against
// whatever you do build, because that is what a fourth table trips over.
//
// The module also carries `forwardsKeyDown`, the one press rule every
// host applies before it holds or forwards a `keydown` (S20-36), so the
// scene's declarative listeners fire the same once per press everywhere.
//
// Row order is load-bearing: the first row claiming a name wins, so `!`
// resolves to the Shifted `Digit1` rather than to `NumpadAdd`, and the
// numpad — whose legacy slots no key name can tell apart from the main
// block's — is reachable only through its physical `code`.
export const KEY_ROWS = [
  { code: "Backspace", slot: 8, key: "Backspace", shifted: [] },
  { code: "Tab", slot: 9, key: "Tab", shifted: [] },
  { code: "Enter", slot: 13, key: "Enter", shifted: [] },
  { code: "ShiftLeft", slot: 16, key: "Shift", shifted: [] },
  { code: "ControlLeft", slot: 17, key: "Control", shifted: [] },
  { code: "AltLeft", slot: 18, key: "Alt", shifted: [] },
  { code: "Pause", slot: 19, key: "Pause", shifted: [] },
  { code: "CapsLock", slot: 20, key: "CapsLock", shifted: [] },
  { code: "Escape", slot: 27, key: "Escape", shifted: [] },
  { code: "Space", slot: 32, key: " ", shifted: [] },
  { code: "PageUp", slot: 33, key: "PageUp", shifted: [] },
  { code: "PageDown", slot: 34, key: "PageDown", shifted: [] },
  { code: "End", slot: 35, key: "End", shifted: [] },
  { code: "Home", slot: 36, key: "Home", shifted: [] },
  { code: "ArrowLeft", slot: 37, key: "ArrowLeft", shifted: [] },
  { code: "ArrowUp", slot: 38, key: "ArrowUp", shifted: [] },
  { code: "ArrowRight", slot: 39, key: "ArrowRight", shifted: [] },
  { code: "ArrowDown", slot: 40, key: "ArrowDown", shifted: [] },
  { code: "PrintScreen", slot: 44, key: "PrintScreen", shifted: [] },
  { code: "Insert", slot: 45, key: "Insert", shifted: [] },
  { code: "Delete", slot: 46, key: "Delete", shifted: [] },
  { code: "Help", slot: 47, key: "Help", shifted: [] },
  { code: "Digit1", slot: 49, key: "1", shifted: ["!"] },
  { code: "Digit2", slot: 50, key: "2", shifted: ["@"] },
  { code: "Digit3", slot: 51, key: "3", shifted: ["#"] },
  { code: "Digit4", slot: 52, key: "4", shifted: ["$"] },
  { code: "Digit5", slot: 53, key: "5", shifted: ["%"] },
  { code: "Digit6", slot: 54, key: "6", shifted: ["^"] },
  { code: "Digit7", slot: 55, key: "7", shifted: ["&"] },
  { code: "Digit8", slot: 56, key: "8", shifted: ["*"] },
  { code: "Digit9", slot: 57, key: "9", shifted: ["("] },
  { code: "Digit0", slot: 48, key: "0", shifted: [")"] },
  { code: "KeyA", slot: 65, key: "a", shifted: ["A"] },
  { code: "KeyB", slot: 66, key: "b", shifted: ["B"] },
  { code: "KeyC", slot: 67, key: "c", shifted: ["C"] },
  { code: "KeyD", slot: 68, key: "d", shifted: ["D"] },
  { code: "KeyE", slot: 69, key: "e", shifted: ["E"] },
  { code: "KeyF", slot: 70, key: "f", shifted: ["F"] },
  { code: "KeyG", slot: 71, key: "g", shifted: ["G"] },
  { code: "KeyH", slot: 72, key: "h", shifted: ["H"] },
  { code: "KeyI", slot: 73, key: "i", shifted: ["I"] },
  { code: "KeyJ", slot: 74, key: "j", shifted: ["J"] },
  { code: "KeyK", slot: 75, key: "k", shifted: ["K"] },
  { code: "KeyL", slot: 76, key: "l", shifted: ["L"] },
  { code: "KeyM", slot: 77, key: "m", shifted: ["M"] },
  { code: "KeyN", slot: 78, key: "n", shifted: ["N"] },
  { code: "KeyO", slot: 79, key: "o", shifted: ["O"] },
  { code: "KeyP", slot: 80, key: "p", shifted: ["P"] },
  { code: "KeyQ", slot: 81, key: "q", shifted: ["Q"] },
  { code: "KeyR", slot: 82, key: "r", shifted: ["R"] },
  { code: "KeyS", slot: 83, key: "s", shifted: ["S"] },
  { code: "KeyT", slot: 84, key: "t", shifted: ["T"] },
  { code: "KeyU", slot: 85, key: "u", shifted: ["U"] },
  { code: "KeyV", slot: 86, key: "v", shifted: ["V"] },
  { code: "KeyW", slot: 87, key: "w", shifted: ["W"] },
  { code: "KeyX", slot: 88, key: "x", shifted: ["X"] },
  { code: "KeyY", slot: 89, key: "y", shifted: ["Y"] },
  { code: "KeyZ", slot: 90, key: "z", shifted: ["Z"] },
  { code: "F1", slot: 112, key: "F1", shifted: [] },
  { code: "F2", slot: 113, key: "F2", shifted: [] },
  { code: "F3", slot: 114, key: "F3", shifted: [] },
  { code: "F4", slot: 115, key: "F4", shifted: [] },
  { code: "F5", slot: 116, key: "F5", shifted: [] },
  { code: "F6", slot: 117, key: "F6", shifted: [] },
  { code: "F7", slot: 118, key: "F7", shifted: [] },
  { code: "F8", slot: 119, key: "F8", shifted: [] },
  { code: "F9", slot: 120, key: "F9", shifted: [] },
  { code: "F10", slot: 121, key: "F10", shifted: [] },
  { code: "F11", slot: 122, key: "F11", shifted: [] },
  { code: "F12", slot: 123, key: "F12", shifted: [] },
  { code: "Semicolon", slot: 186, key: ";", shifted: [":"] },
  { code: "Equal", slot: 187, key: "=", shifted: ["+"] },
  { code: "Comma", slot: 188, key: ",", shifted: ["<"] },
  { code: "Minus", slot: 189, key: "-", shifted: ["_"] },
  { code: "Period", slot: 190, key: ".", shifted: [">"] },
  { code: "Slash", slot: 191, key: "/", shifted: ["?"] },
  { code: "Backquote", slot: 192, key: "`", shifted: ["~"] },
  { code: "BracketLeft", slot: 219, key: "[", shifted: ["{"] },
  { code: "Backslash", slot: 220, key: "\\", shifted: ["|"] },
  { code: "BracketRight", slot: 221, key: "]", shifted: ["}"] },
  { code: "Quote", slot: 222, key: "'", shifted: ["\""] },
  { code: "ShiftRight", slot: 16, key: "Shift", shifted: [] },
  { code: "ControlRight", slot: 17, key: "Control", shifted: [] },
  { code: "AltRight", slot: 18, key: "Alt", shifted: [] },
  { code: "MetaLeft", slot: 91, key: "Meta", shifted: [] },
  { code: "MetaRight", slot: 92, key: "Meta", shifted: [] },
  { code: "ContextMenu", slot: 93, key: "ContextMenu", shifted: [] },
  { code: "NumLock", slot: 144, key: "NumLock", shifted: [] },
  { code: "ScrollLock", slot: 145, key: "ScrollLock", shifted: [] },
  { code: "NumpadEnter", slot: 13, key: "Enter", shifted: [] },
  { code: "Numpad0", slot: 96, key: "0", shifted: [] },
  { code: "Numpad1", slot: 97, key: "1", shifted: [] },
  { code: "Numpad2", slot: 98, key: "2", shifted: [] },
  { code: "Numpad3", slot: 99, key: "3", shifted: [] },
  { code: "Numpad4", slot: 100, key: "4", shifted: [] },
  { code: "Numpad5", slot: 101, key: "5", shifted: [] },
  { code: "Numpad6", slot: 102, key: "6", shifted: [] },
  { code: "Numpad7", slot: 103, key: "7", shifted: [] },
  { code: "Numpad8", slot: 104, key: "8", shifted: [] },
  { code: "Numpad9", slot: 105, key: "9", shifted: [] },
  { code: "NumpadMultiply", slot: 106, key: "*", shifted: [] },
  { code: "NumpadAdd", slot: 107, key: "+", shifted: [] },
  { code: "NumpadSubtract", slot: 109, key: "-", shifted: [] },
  { code: "NumpadDecimal", slot: 110, key: ".", shifted: [] },
  { code: "NumpadDivide", slot: 111, key: "/", shifted: [] },
  { code: "NumpadEqual", slot: 187, key: "=", shifted: [] },
];

export const KEY_FIXTURE = [
  { event: { code: "ArrowLeft", key: "ArrowLeft" }, slot: 37 },
  { event: { code: "ArrowUp", key: "ArrowUp" }, slot: 38 },
  { event: { code: "ArrowRight", key: "ArrowRight" }, slot: 39 },
  { event: { code: "ArrowDown", key: "ArrowDown" }, slot: 40 },
  { event: { code: "Space", key: " " }, slot: 32 },
  { event: { code: "KeyW", key: "w" }, slot: 87 },
  { event: { code: "KeyA", key: "a" }, slot: 65 },
  { event: { code: "KeyS", key: "s" }, slot: 83 },
  { event: { code: "KeyD", key: "d" }, slot: 68 },
  { event: { code: "Digit7", key: "7" }, slot: 55 },
  { event: { code: "Enter", key: "Enter" }, slot: 13 },
  { event: { code: "Escape", key: "Escape" }, slot: 27 },
  { event: { code: "Backspace", key: "Backspace" }, slot: 8 },
  { event: { code: "Tab", key: "Tab" }, slot: 9 },
  { event: { code: "Home", key: "Home" }, slot: 36 },
  { event: { code: "End", key: "End" }, slot: 35 },
  { event: { code: "PageUp", key: "PageUp" }, slot: 33 },
  { event: { code: "PageDown", key: "PageDown" }, slot: 34 },
  { event: { code: "Delete", key: "Delete" }, slot: 46 },
  { event: { code: "Insert", key: "Insert" }, slot: 45 },
  { event: { code: "F1", key: "F1" }, slot: 112 },
  { event: { code: "F12", key: "F12" }, slot: 123 },
  { event: { code: "Comma", key: "," }, slot: 188 },
  { event: { code: "Minus", key: "-" }, slot: 189 },
  { event: { code: "Period", key: "." }, slot: 190 },
  { event: { code: "Slash", key: "/" }, slot: 191 },
  { event: { code: "Semicolon", key: ";" }, slot: 186 },
  { event: { code: "Quote", key: "'" }, slot: 222 },
  { event: { code: "BracketLeft", key: "[" }, slot: 219 },
  { event: { code: "BracketRight", key: "]" }, slot: 221 },
  { event: { code: "Backquote", key: "`" }, slot: 192 },
  { event: { code: "Equal", key: "=" }, slot: 187 },
  { event: { code: "Backslash", key: "\\" }, slot: 220 },
  { event: { code: "MetaLeft", key: "Meta" }, slot: 91 },
  { event: { code: "CapsLock", key: "CapsLock" }, slot: 20 },
  { event: { code: "NumLock", key: "NumLock" }, slot: 144 },
  { event: { code: "Digit1", key: "!" }, slot: 49 },
  { event: { code: "KeyA", key: "A" }, slot: 65 },
  { event: { code: "Comma", key: "<" }, slot: 188 },
  { event: { code: "Equal", key: "+" }, slot: 187 },
  { event: { code: "", key: "ArrowRight" }, slot: 39 },
  { event: { code: "", key: "a" }, slot: 65 },
  { event: { code: "", key: "A" }, slot: 65 },
  { event: { code: "", key: ";" }, slot: 186 },
  { event: { code: "", key: "Semicolon" }, slot: 186 },
  { event: { code: "", key: "Space" }, slot: 32 },
  { event: { code: "", key: "0" }, slot: 48 },
  { event: { code: "", key: "*" }, slot: 56 },
  { event: { code: "Numpad5", key: "5" }, slot: 101 },
  { event: { code: "NumpadEnter", key: "Enter" }, slot: 13 },
  { event: { code: "NumpadDecimal", key: "." }, slot: 110 },
  { event: { code: "Unidentified", key: "Unidentified" }, slot: null },
  { event: { code: "", key: "Unidentified" }, slot: null },
  { event: { code: "", key: "Dead" }, slot: null },
  { event: { code: "", key: "AltGraph" }, slot: null },
  { event: { code: "", key: "Process" }, slot: null },
  { event: { code: "", key: "VolumeUp" }, slot: null },
  { event: { code: "", key: "€" }, slot: null },
];

const byCode = new Map();
const byName = new Map();
// Two passes, in row order, so a name resolves to the main block before
// any code alias: `slot_for_name` in
// `crates/la-playback/src/interaction/key_table.rs` is the same lookup in Rust.
for (const row of KEY_ROWS) {
  for (const name of [row.key, ...row.shifted]) {
    if (!byName.has(name)) byName.set(name, row.slot);
  }
}
for (const row of KEY_ROWS) {
  if (!byCode.has(row.code)) byCode.set(row.code, row.slot);
  if (!byName.has(row.code)) byName.set(row.code, row.slot);
}

/** The slot a `KeyboardEvent` holds, or `null` when the table does not
    name that key: no host holds it, and `keyDown(0)` stays false. */
export function keySlot(event) {
  const code = event?.code ?? '';
  const name = event?.key ?? '';
  return byCode.get(code) ?? byName.get(name) ?? null;
}

/** Whether a `keydown` is a fresh press a scene should see (S20-36).
    An OS auto-repeat, a Ctrl/Alt/Meta chord that belongs to the browser
    or the page, and an IME composition event are none of those, so every
    host asks this before it holds, forwards `keyDown`, or types the
    character. Rejected browser-owned events never become scene input. */
export function forwardsKeyDown(event) {
  return !event.repeat && !event.ctrlKey && !event.altKey && !event.metaKey
    && !event.isComposing;
}
