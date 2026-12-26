// What replay.lax reads: little-endian numbers, and text as its length in 16 bits and then UTF-8.
export class Bytes {
  #all = new Uint8Array(4096); #view = new DataView(this.#all.buffer); #at = 0;
  #room(more) {
    if (this.#at + more <= this.#all.length) return;
    const larger = new Uint8Array(Math.max(this.#all.length * 2, this.#at + more)); larger.set(this.#all); this.#all = larger; this.#view = new DataView(larger.buffer);
  }
  u8(value) { this.#room(1); this.#view.setUint8(this.#at, value); this.#at += 1; return this; }
  u16(value) { if (!(value >= 0 && value <= 0xffff)) throw new RangeError(`${value} does not fit 16 bits`); this.#room(2); this.#view.setUint16(this.#at, value, true); this.#at += 2; return this; }
  u32(value) { this.#room(4); this.#view.setUint32(this.#at, value, true); this.#at += 4; return this; }
  f32(value) { this.#room(4); this.#view.setFloat32(this.#at, value, true); this.#at += 4; return this; }
  text(value) {
    let bytes = new TextEncoder().encode(String(value ?? ""));
    if (bytes.length > 400) bytes = new TextEncoder().encode(new TextDecoder().decode(bytes.subarray(0, 396)).replace(/\uFFFD+$/, "") + "…");
    this.u16(bytes.length); this.#room(bytes.length); this.#all.set(bytes, this.#at); this.#at += bytes.length; return this;
  }
  points(list) { this.u16(list.length); for (const [x, y] of list) this.f32(x).f32(y); return this; }
  get length() { return this.#at; }
  done() { return this.#all.slice(0, this.#at); }
}
