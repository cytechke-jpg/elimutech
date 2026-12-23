import crypto from "node:crypto";

export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString("base64url");
export const sha256 = (v: string | Uint8Array) => crypto.createHash("sha256").update(v).digest("hex");
export const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
export const sixDigits = () => String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");

// ---- TOTP (RFC 6238, SHA-1, 30 s, 6 digits), for staff multi-factor sign-in ----
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export const base32Encode = (buf: Buffer) => {
  let bits = 0, value = 0, out = "";
  for (const b of buf) { value = (value << 8) | b; bits += 8; while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
};
export const base32Decode = (s: string) => {
  let bits = 0, value = 0; const out: number[] = [];
  for (const ch of s.replace(/=+$/, "").toUpperCase()) { const i = B32.indexOf(ch); if (i < 0) continue; value = (value << 5) | i; bits += 5; if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
};
export const newTotpSecret = () => base32Encode(crypto.randomBytes(20));
export function totp(secret: string, atMs = Date.now()): string {
  const counter = Math.floor(atMs / 30_000);
  const buf = Buffer.alloc(8); buf.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac("sha1", base32Decode(secret)).update(buf).digest();
  const o = h[h.length - 1] & 15;
  const code = ((h[o] & 127) << 24 | h[o + 1] << 16 | h[o + 2] << 8 | h[o + 3]) % 1_000_000;
  return String(code).padStart(6, "0");
}
/** Accepts the current code and one step either side (clock drift). */
export const verifyTotp = (secret: string, code: string, atMs = Date.now()) =>
  /^\d{6}$/.test(code) && [-1, 0, 1].some((d) => safeEqual(totp(secret, atMs + d * 30_000), code));
