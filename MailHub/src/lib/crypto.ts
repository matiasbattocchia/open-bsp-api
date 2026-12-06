import crypto from "crypto";

const ALGORITHM = "aes-256-gcm";

function getEncryptionKey(): Buffer {
  const raw = process.env.ENCRYPTION_KEY || process.env.AUTH_SECRET || "Mailhub-fallback-dev-key-32-bytes";
  // Derive a deterministic 32-byte key using SHA-256 so any key length works safely
  return crypto.createHash("sha256").update(raw).digest();
}

/**
 * Encrypts sensitive strings (e.g. SMTP passwords) with AES-256-GCM.
 */
export function encryptSecret(plaintext: string): string {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString("hex")}:${authTag.toString("hex")}:${encrypted.toString("hex")}`;
}

/**
 * Decrypts AES-256-GCM encrypted strings.
 */
export function decryptSecret(ciphertext: string): string {
  if (!ciphertext) return "";
  const parts = ciphertext.split(":");
  if (parts.length !== 3) {
    throw new Error("Invalid encrypted secret format");
  }
  const [ivHex, authTagHex, encryptedHex] = parts;
  const key = getEncryptionKey();
  const iv = Buffer.from(ivHex, "hex");
  const authTag = Buffer.from(authTagHex, "hex");
  const encrypted = Buffer.from(encryptedHex, "hex");

  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  return decrypted.toString("utf8");
}

/**
 * Generates a cryptographically secure API key with a recognizable prefix.
 * Format: mk_live_<48_hex_chars>
 */
export function generateApiKey(): {
  rawKey: string;
  keyHash: string;
  keyPrefix: string;
  last4: string;
} {
  const randomPart = crypto.randomBytes(24).toString("hex");
  const rawKey = `mk_live_${randomPart}`;
  const keyHash = hashApiKey(rawKey);
  const keyPrefix = rawKey.slice(0, 14);
  const last4 = rawKey.slice(-4);
  return { rawKey, keyHash, keyPrefix, last4 };
}

/**
 * Computes SHA-256 hash of an API key for secure storage and lookup.
 */
export function hashApiKey(rawKey: string): string {
  return crypto.createHash("sha256").update(rawKey).digest("hex");
}

/**
 * Decrypts an AES-256-GCM encrypted API request payload using the API key's SHA-256 hash (32 bytes).
 * Format: "<ivHex>:<authTagHex>:<ciphertextHex>"
 */
export function decryptApiPayload(encryptedPayload: string, keyHashHex: string): unknown {
  const parts = encryptedPayload.split(":");
  if (parts.length !== 3) {
    throw new Error("Invalid encryptedPayload format. Expected ivHex:authTagHex:ciphertextHex");
  }
  const [ivHex, authTagHex, ciphertextHex] = parts;
  const key = Buffer.from(keyHashHex, "hex");
  const iv = Buffer.from(ivHex, "hex");
  const authTag = Buffer.from(authTagHex, "hex");
  const ciphertext = Buffer.from(ciphertextHex, "hex");

  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(decrypted.toString("utf8"));
}

/**
 * Encrypts an arbitrary string (e.g. full JSON backup) using scrypt + AES-256-GCM.
 */
export function encryptBackupPayload(plaintext: string, passphrase?: string): {
  format: "Mailhub-encrypted-backup";
  version: 1;
  alg: "aes-256-gcm";
  kdf: "scrypt";
  usesServerKey: boolean;
  salt: string;
  iv: string;
  authTag: string;
  ciphertext: string;
} {
  const secret = passphrase?.trim() || process.env.ENCRYPTION_KEY || process.env.AUTH_SECRET || "Mailhub-fallback-dev-key-32-bytes";
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(secret, salt, 32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);

  return {
    format: "Mailhub-encrypted-backup",
    version: 1,
    alg: "aes-256-gcm",
    kdf: "scrypt",
    usesServerKey: !passphrase?.trim(),
    salt: salt.toString("hex"),
    iv: iv.toString("hex"),
    authTag: cipher.getAuthTag().toString("hex"),
    ciphertext: encrypted.toString("hex"),
  };
}

/**
 * Decrypts a scrypt + AES-256-GCM encrypted backup envelope.
 */
export function decryptBackupPayload(
  envelope: { salt: string; iv: string; authTag: string; ciphertext: string },
  passphrase?: string
): string {
  const secret = passphrase?.trim() || process.env.ENCRYPTION_KEY || process.env.AUTH_SECRET || "Mailhub-fallback-dev-key-32-bytes";
  const salt = Buffer.from(envelope.salt, "hex");
  const key = crypto.scryptSync(secret, salt, 32);
  const iv = Buffer.from(envelope.iv, "hex");
  const authTag = Buffer.from(envelope.authTag, "hex");
  const ciphertext = Buffer.from(envelope.ciphertext, "hex");

  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString("utf8");
}
