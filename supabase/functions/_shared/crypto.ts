/**
 * Compares two strings in time that depends only on their length, not on
 * where they first differ, so a signature or token check leaks nothing about
 * how much of a guess was right. Lengths are not secret here (a hex HMAC or a
 * configured token has a known length), so unequal lengths return early.
 */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;

  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * An API key's sha256, in hex: what `api_keys.key_hash` holds (the database's
 * api_key_hash), so a request's key finds its row while the key itself stays
 * in the vault.
 */
export async function apiKeyHash(key: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(key),
  );
  return Array.from(
    new Uint8Array(digest),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}
