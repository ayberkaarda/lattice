/** Fills `bytes` with cryptographically strong random values. */
export type RandomFill = (bytes: Uint8Array<ArrayBuffer>) => void;

const defaultFill: RandomFill = (bytes) => {
  crypto.getRandomValues(bytes);
};

function hex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, '0');
  }
  return `${out.slice(0, 8)}-${out.slice(8, 12)}-${out.slice(12, 16)}-${out.slice(16, 20)}-${out.slice(20)}`;
}

/**
 * A lower-case RFC 9562 UUIDv7: 48-bit millisecond timestamp, version 7, RFC variant, random
 * remainder. New node and link ids must be minted when the user acts (the server rejects ids
 * whose timestamp is outside its freshness window).
 */
export function uuidv7(nowMs: number = Date.now(), fill: RandomFill = defaultFill): string {
  const bytes = new Uint8Array(16);
  fill(bytes);
  let time = Math.max(0, Math.floor(nowMs));
  for (let i = 5; i >= 0; i -= 1) {
    bytes[i] = time % 256;
    time = Math.floor(time / 256);
  }
  bytes[6] = 0x70 | ((bytes[6] ?? 0) & 0x0f);
  bytes[8] = 0x80 | ((bytes[8] ?? 0) & 0x3f);
  return hex(bytes);
}

/** A random lower-case UUIDv4, used as this editor instance's `client_id`. */
export function uuidv4(fill: RandomFill = defaultFill): string {
  const bytes = new Uint8Array(16);
  fill(bytes);
  bytes[6] = 0x40 | ((bytes[6] ?? 0) & 0x0f);
  bytes[8] = 0x80 | ((bytes[8] ?? 0) & 0x3f);
  return hex(bytes);
}
