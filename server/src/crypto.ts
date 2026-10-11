import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";

export function newId(): string {
  return randomUUID();
}

export function newOpaqueToken(): string {
  return randomBytes(32).toString("base64url");
}

export function tokenHash(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

export function hmacBase64url(secret: Buffer, value: string): string {
  return createHmac("sha256", secret).update(value, "utf8").digest("base64url");
}

export function hmacBytes(secret: Buffer, value: string): Buffer {
  return createHmac("sha256", secret).update(value, "utf8").digest();
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** CSPRNG digits; the string form intentionally preserves a leading zero. */
export function newOtp(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

export function otpDigest(secret: Buffer, challengeId: string, email: string, purpose: string, code: string): Buffer {
  return hmacBytes(secret, `${challengeId}\u0000${email}\u0000${purpose}\u0000${code}`);
}

export function secureEqual(left: Buffer, right: Buffer): boolean {
  return left.byteLength === right.byteLength && timingSafeEqual(left, right);
}

export function normalizeEmail(input: string): string | null {
  const email = input.trim().toLowerCase();
  // This intentionally does not remove dots or plus suffixes: provider-specific normalization is unsafe.
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return email;
}

export function isUuid(input: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input);
}
