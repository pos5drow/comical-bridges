/**
 * Byte helpers for bridges that work on bytes themselves: hex and URL-safe base64 in, base64 and
 * UTF-8 text out. The SDK has standard base64 both ways.
 */

const CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Standard, padded base64 of `bytes`. */
export function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    out += CHARS[a >> 2]! + CHARS[((a & 3) << 4) | ((b ?? 0) >> 4)]!;
    out += b === undefined ? "=" : CHARS[((b & 15) << 2) | ((c ?? 0) >> 6)]!;
    out += c === undefined ? "=" : CHARS[c & 63]!;
  }
  return out;
}

/** URL-safe (or standard) base64, with or without padding, as bytes; undefined when malformed. */
export function base64UrlToBytes(text: string): Uint8Array | undefined {
  const clean = text.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  if (!/^[A-Za-z0-9+/]*$/.test(clean) || clean.length % 4 === 1) return undefined;
  const out: number[] = [];
  let buf = 0;
  let bits = 0;
  for (const ch of clean) {
    buf = (buf << 6) | CHARS.indexOf(ch);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buf >> bits) & 0xff);
    }
  }
  return Uint8Array.from(out);
}

/** Hex as bytes; undefined when it isn't a whole number of hex pairs. */
export function hexToBytes(hex: string): Uint8Array | undefined {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) return undefined;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

const utf8 = new TextDecoder();

/**
 * `bytes` as UTF-8 text, decoded from an exact copy. On a phone, bridges run in their own JS context
 * and the engine's `TextDecoder` stand-in comes from another, where `bytes instanceof Uint8Array` is
 * false; it then decodes `bytes.buffer` whole, ignoring a view's offset and length. A copy owns its
 * whole buffer, so either way the result is right.
 */
export function utf8Text(bytes: Uint8Array): string {
  return utf8.decode(bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes : bytes.slice());
}
