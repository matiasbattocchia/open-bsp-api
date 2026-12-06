import crypto from 'node:crypto';
import argon2 from 'argon2';

/**
 * Argon2id password hashing parameters
 * Memory cost: 64MB (65536 KiB)
 * Time cost: 3 iterations
 * Parallelism: 1
 * Type: Argon2id (resistant to side-channel and GPU cracking)
 */
export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, {
    type: argon2.argon2id,
    memoryCost: 65536,
    timeCost: 3,
    parallelism: 1,
  });
}

export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, password);
  } catch {
    return false;
  }
}

/**
 * Generate a cryptographically secure random token (URL-safe base64)
 */
export function generateSecureToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

/**
 * Hash a one-time token using SHA-256 for safe database storage.
 * We never store raw invitation or reset tokens in the database.
 */
export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/**
 * AES-256-GCM symmetric encryption for database at-rest values (e.g. SMTP password).
 * Stored format: <iv_hex>:<auth_tag_hex>:<ciphertext_hex>
 */
export function encryptAtRest(plaintext: string, secretHexKey: string): string {
  if (!secretHexKey || secretHexKey.length < 32) {
    throw new Error('Encryption key must be at least 32 characters (256 bits)');
  }
  const key = crypto.createHash('sha256').update(secretHexKey).digest(); // Ensure exactly 32 bytes
  const iv = crypto.randomBytes(12); // Standard 96-bit IV for GCM
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);

  let ciphertext = cipher.update(plaintext, 'utf8', 'hex');
  ciphertext += cipher.final('hex');
  const tag = cipher.getAuthTag().toString('hex');

  return `${iv.toString('hex')}:${tag}:${ciphertext}`;
}

export function decryptAtRest(encryptedPayload: string, secretHexKey: string): string {
  if (!secretHexKey) {
    throw new Error('Encryption key is required for decryption');
  }
  const parts = encryptedPayload.split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted payload format');
  }
  const [ivHex, tagHex, ciphertextHex] = parts;
  const key = crypto.createHash('sha256').update(secretHexKey).digest();
  const iv = Buffer.from(ivHex, 'hex');
  const tag = Buffer.from(tagHex, 'hex');

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);

  let decrypted = decipher.update(ciphertextHex, 'hex', 'utf8');
  decrypted += decipher.final('utf8');
  return decrypted;
}

/**
 * Verify PKCE S256 challenge
 * code_challenge == BASE64URL(SHA256(code_verifier))
 */
export function verifyPkceS256(codeVerifier: string, codeChallenge: string): boolean {
  if (!codeVerifier || !codeChallenge) return false;
  const computed = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  return crypto.timingSafeEqual(Buffer.from(computed), Buffer.from(codeChallenge));
}
