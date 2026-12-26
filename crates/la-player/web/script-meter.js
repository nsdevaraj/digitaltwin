// Instrument bytes, not a self-reported custom section: an opaque Module cannot
// prove that every loop/back-edge was metered. Unknown instruction sets fail closed.
export const FUEL = "__littlea_fuel";
export const START = "__littlea_start";
/** Linear-memory ceiling (2048 pages, 128 MiB) for main scripts and workers alike. */
export const SCRIPT_MEMORY_PAGES = 2048;
/** Bulk memory ops cost one checkpoint plus one per this many bytes. */
export const BULK_BYTES_PER_CHECKPOINT = 16;
/** Bulk table ops cost one checkpoint plus one per this many entries. */
export const BULK_ENTRIES_PER_CHECKPOINT = 1;
// Module -> the page ceiling it was compiled under (Infinity for none).
const certified = new WeakMap();
const functionTypes = new WeakMap();
const uleb = (n) => n < 128 ? [n] : [(n & 127) | 128, ...uleb(Math.floor(n / 128))];
const string = (s) => { const b = new TextEncoder().encode(s); return [...uleb(b.length), ...b]; };
const section = (id, bytes) => [id, ...uleb(bytes.length), ...bytes];

class Reader {
  constructor(bytes) { this.bytes = bytes; this.pos = 0; }
  byte() {
    if (this.pos >= this.bytes.length) throw new Error("truncated script WASM");
    return this.bytes[this.pos++];
  }
  leb(max = 5) {
    let n = 0, scale = 1;
    for (let i = 0; i < max; i++, scale *= 128) {
      const b = this.byte();
      n += (b & 127) * scale;
      if (!(b & 128)) return n;
    }
    throw new Error("invalid script WASM integer");
  }
  skip(n) {
    if (n < 0 || n > this.bytes.length - this.pos) throw new Error("truncated script WASM");
    this.pos += n;
  }
  name() {
    const n = this.leb(), start = this.pos;
    this.skip(n);
    return new TextDecoder("utf-8", { fatal: true }).decode(this.bytes.subarray(start, this.pos));
  }
  limits() {
    const flags = this.leb();
    if (flags > 1) throw new Error("shared/memory64 script memories are not supported by the meter");
    this.leb();
    if (flags) this.leb();
  }
}

export function scriptFunctionTypes(module) {
  return functionTypes.get(module);
}

function instruction(r) {
  const op = r.byte();
  if ([0x02, 0x03, 0x04].includes(op)) r.leb(); // block type (signed LEB, width only)
  else if ([0x0c, 0x0d, 0x10, 0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0xd2].includes(op)) r.leb();
  else if (op === 0x0e) { const n = r.leb(); for (let i = 0; i <= n; i++) r.leb(); }
  else if (op === 0x11) { r.leb(); r.leb(); }
  else if (op === 0x1c) { const n = r.leb(); for (let i = 0; i < n; i++) r.byte(); }
  else if (op >= 0x28 && op <= 0x3e) {
    if (r.leb() >= 64) throw new Error("multi-memory script instructions are not supported by the meter");
    r.leb();
  }
  else if (op === 0x3f || op === 0x40) r.leb();
  else if (op === 0x41) r.leb();
  else if (op === 0x42) r.leb(10);
  else if (op === 0x43) r.skip(4);
  else if (op === 0x44) r.skip(8);
  else if (op === 0xd0) r.leb();
  else if (op === 0xfc) {
    const sub = r.leb();
    if ([8, 10, 12, 14].includes(sub)) { r.leb(); r.leb(); }
    else if ([9, 11, 13, 15, 16, 17].includes(sub)) r.leb();
    else if (sub > 7) throw new Error(`unsupported script WASM instruction fc:${sub}`);
    return 0xfc00 | sub;
  } else if (![0x00, 0x01, 0x05, 0x0b, 0x0f, 0x1a, 0x1b, 0xd1].includes(op) && !(op >= 0x45 && op <= 0xc4)) {
    throw new Error(`unsupported script WASM instruction 0x${op.toString(16)}`);
  }
  return op;
}

export function compileMeteredScript(input, { maximumMemoryPages, sharedMemory = false } = {}) {
  if (input instanceof WebAssembly.Module) {
    if (!certified.has(input)) throw new Error("unmetered WebAssembly.Module: pass script bytes or use ScriptHost.compile(bytes)");
    if (maximumMemoryPages !== undefined && !(certified.get(input) <= maximumMemoryPages)) {
      throw new Error("Pass script bytes to enforce a memory ceiling");
    }
    return input;
  }
  const bytes = ArrayBuffer.isView(input)
    ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
    : new Uint8Array(input);
  // Validate the ORIGINAL before rewriting. In particular, original code cannot
  // refer to the appended fuel global or the extracted start export.
  new WebAssembly.Module(bytes);
  const r = new Reader(bytes);
  r.skip(8);
  const sections = [];
  const types = [], functions = [], imports = [], exports = new Map();
  let importedGlobals = 0, globals = 0, start = null;
  while (r.pos < bytes.length) {
    const id = r.byte(), size = r.leb(), begin = r.pos;
    r.skip(size);
    let data = bytes.subarray(begin, r.pos);
    const s = new Reader(data);
    if (id === 1) {
      const count = s.leb();
      for (let i = 0; i < count; i++) {
        if (s.byte() !== 0x60) throw new Error("Unsupported script function signature");
        const values = () => Array.from({ length: s.leb() }, () => {
          const type = s.byte();
          if (![0x7f, 0x7e, 0x7d, 0x7c, 0x7b, 0x70, 0x6f].includes(type)) throw new Error("Unsupported script value type");
          return type;
        });
        types.push({ params: values(), results: values() });
      }
    }
    if (id === 2) {
      const count = s.leb();
      for (let i = 0; i < count; i++) {
        const module = s.name(), name = s.name();
        switch (s.byte()) {
          case 0: {
            const type = s.leb();
            functions.push(type);
            imports.push({ module, name, signature: types[type] });
            break;
          }
          case 1: s.byte(); s.limits(); break;
          // Hosts reject imported memories (the ceiling below covers only
          // a defined one) with their own typed import errors.
          case 2: s.limits(); break;
          case 3: s.byte(); s.byte(); importedGlobals++; break;
          default: throw new Error("unsupported script WASM import");
        }
      }
    }
    if (id === 3) {
      const count = s.leb();
      for (let i = 0; i < count; i++) functions.push(s.leb());
    }
    if (id === 5 && maximumMemoryPages !== undefined) {
      if (!Number.isSafeInteger(maximumMemoryPages) || maximumMemoryPages < 0) throw new Error("Invalid script memory ceiling");
      if (s.leb() !== 1) throw new Error("Scripts must declare exactly one non-shared memory");
      // Bit 0: has a maximum; bit 1: shared (always with a maximum); bit 2: memory64.
      const flags = s.leb();
      if (flags > (sharedMemory ? 3 : 1) || flags === 2) throw new Error("Shared/memory64 script memories are not supported");
      const initial = s.leb(), maximum = flags & 1 ? s.leb() : maximumMemoryPages;
      if (initial > maximumMemoryPages) throw new Error(`Script initial memory exceeds the ${maximumMemoryPages}-page ceiling`);
      data = new Uint8Array([1, flags | 1, ...uleb(initial), ...uleb(Math.min(maximum, maximumMemoryPages))]);
    }
    if (id === 6) globals = s.leb();
    if (id === 7) {
      const count = s.leb();
      for (let i = 0; i < count; i++) {
        const name = s.name();
        if (name === FUEL || name === START) throw new Error(`reserved script export: ${name}`);
        const kind = s.byte(), index = s.leb();
        exports.set(name, kind === 0 ? types[functions[index]] : null);
      }
    }
    if (id === 8) start = s.leb();
    else sections.push({ id, data });
  }
  const fuel = importedGlobals + globals;
  const insert = (id, data) => {
    let at = sections.findIndex((s) => s.id !== 0 && s.id > id);
    if (at < 0) at = sections.length;
    sections.splice(at, 0, { id, data });
  };
  const appendVector = (id, additions, count) => {
    const s = sections.find((s) => s.id === id);
    if (!s) insert(id, [...uleb(count), ...additions]);
    else {
      const rd = new Reader(s.data), n = rd.leb();
      s.data = [...uleb(n + count), ...s.data.subarray(rd.pos), ...additions];
    }
  };
  appendVector(6, [0x7e, 1, 0x42, 0, 0x0b], 1); // private mutable i64, initially zero
  appendVector(7, [
    ...string(FUEL), 3, ...uleb(fuel),
    ...(start === null ? [] : [...string(START), 0, ...uleb(start)]),
  ], start === null ? 1 : 2);
  const charge = [
    0x23, ...uleb(fuel), 0x42, 0, 0x57, 0x04, 0x40,
    0x42, 0x7f, 0x24, ...uleb(fuel), 0x00, 0x0b,
    0x23, ...uleb(fuel), 0x42, 1, 0x7d, 0x24, ...uleb(fuel),
  ];
  // A bulk op's work grows with its length operand (top of stack), so it pays
  // 1 + length/16 for memory bytes or 1 + length for table entries, checked
  // before the op runs. The length is parked in one appended i32 local.
  const bulkCharge = (scratch, shift) => {
    const cost = [0x20, ...uleb(scratch), 0xad, ...(shift ? [0x42, shift, 0x88] : []), 0x42, 1, 0x7c];
    return [
      0x21, ...uleb(scratch),
      0x23, ...uleb(fuel), ...cost, 0x53, 0x04, 0x40,
      0x42, 0x7f, 0x24, ...uleb(fuel), 0x00, 0x0b,
      0x23, ...uleb(fuel), ...cost, 0x7d, 0x24, ...uleb(fuel),
      0x20, ...uleb(scratch),
    ];
  };
  const byteShift = Math.log2(BULK_BYTES_PER_CHECKPOINT);
  const entryShift = Math.log2(BULK_ENTRIES_PER_CHECKPOINT);
  const BULK = new Map([
    [0xfc08, byteShift], [0xfc0a, byteShift], [0xfc0b, byteShift], // memory.init/copy/fill
    [0xfc0c, entryShift], [0xfc0e, entryShift], [0xfc0f, entryShift], [0xfc11, entryShift], // table.init/copy/grow/fill
  ]);
  const code = sections.find((s) => s.id === 10);
  if (code) {
    const rd = new Reader(code.data), n = rd.leb(), out = [...uleb(n)];
    for (let i = 0; i < n; i++) {
      const size = rd.leb(), begin = rd.pos;
      rd.skip(size);
      const body = new Reader(code.data.subarray(begin, rd.pos));
      const locals = body.leb(), groups = body.pos;
      let scratch = types[functions[imports.length + i]].params.length;
      for (let j = 0; j < locals; j++) { scratch += body.leb(); body.byte(); }
      const header = body.pos, instructions = [];
      let bulk = false;
      while (body.pos < body.bytes.length) {
        const at = body.pos, op = instruction(body);
        // else/end are delimiters, not executed checkpoints. Charging in the
        // branch body catches even a tight `loop { br 0 }` and recursive calls.
        // Wasmtime also treats nop/drop/block/loop/unreachable/return as free;
        // the units differ, so browser and native budgets are not comparable.
        if (BULK.has(op)) { bulk = true; instructions.push(...bulkCharge(scratch, BULK.get(op))); }
        else if (op !== 0x05 && op !== 0x0b) instructions.push(...charge);
        for (const b of body.bytes.subarray(at, body.pos)) instructions.push(b);
      }
      const result = bulk
        ? [...uleb(locals + 1), ...body.bytes.subarray(groups, header), 1, 0x7f]
        : [...body.bytes.subarray(0, header)];
      for (const b of instructions) result.push(b);
      out.push(...uleb(result.length));
      // Avoid spread's engine argument-count limit for large compiled bodies.
      for (const b of result) out.push(b);
    }
    code.data = out;
  }
  const out = [...bytes.subarray(0, 8)];
  for (const s of sections) for (const b of section(s.id, s.data)) out.push(b);
  const module = new WebAssembly.Module(new Uint8Array(out));
  certified.set(module, maximumMemoryPages ?? Infinity);
  functionTypes.set(module, { imports, exports });
  return module;
}
