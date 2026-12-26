/** Certify only trivial WASM value queries. Unknown shapes remain recorded.
 * Names are irrelevant: a get-prefixed export with stores/calls is not pure. */
export function readOnlyScriptExports(bytes) {
  try {
    let at = 8, imports = 0;
    const exports = [], bodies = [];
    const byte = () => {
      if (at >= bytes.length) throw new Error("Truncated WASM");
      return bytes[at++];
    };
    const leb = (limit = 5) => {
      let value = 0, shift = 0;
      for (let i = 0; i < limit; i++) {
        const next = byte();
        value += (next & 127) * 2 ** shift;
        if (!(next & 128)) return value;
        shift += 7;
      }
      throw new Error("Invalid WASM integer");
    };
    const name = () => {
      const length = leb(), start = at;
      at += length;
      if (at > bytes.length) throw new Error("Truncated WASM name");
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(start, at));
    };
    if (bytes.length < 8 || ![0, 97, 115, 109, 1, 0, 0, 0].every((value, index) => bytes[index] === value)) return new Set();
    while (at < bytes.length) {
      const id = byte(), size = leb(), end = at + size;
      if (end > bytes.length) return new Set();
      if (id === 2) {
        const count = leb();
        for (let i = 0; i < count; i++) {
          name(); name();
          if (byte() !== 0) return new Set();
          leb();
          imports++;
        }
      } else if (id === 7) {
        const count = leb();
        for (let i = 0; i < count; i++) {
          const exportName = name(), kind = byte(), index = leb();
          if (kind === 0) exports.push([exportName, index]);
        }
      } else if (id === 10) {
        const count = leb();
        for (let i = 0; i < count; i++) {
          const length = leb(), finish = at + length;
          if (finish > end) return new Set();
          let readonly = false;
          if (leb() === 0) {
            const op = byte();
            if ([0x20, 0x23, 0x41, 0x42].includes(op)) {
              leb(op === 0x42 ? 10 : 5);
              readonly = true;
            } else if (op === 0x43 || op === 0x44) {
              at += op === 0x43 ? 4 : 8;
              readonly = true;
            }
            if (readonly) {
              if (bytes[at] === 0x0f) at++;
              readonly = byte() === 0x0b && at === finish;
            }
          }
          bodies.push(readonly);
          at = finish;
        }
      }
      if (at > end) return new Set();
      at = end;
    }
    return new Set(exports.filter(([, index]) => index >= imports && bodies[index - imports]).map(([name]) => name));
  } catch {
    return new Set();
  }
}
