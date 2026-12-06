import { describe, it, expect } from 'vitest';
import {
  hashPassword,
  verifyPassword,
  generateSecureToken,
  hashToken,
  encryptAtRest,
  decryptAtRest,
  verifyPkceS256,
} from './crypto.js';

describe('Crypto Utilities', () => {
  it('hashes and verifies password using Argon2id', async () => {
    const password = 'SuperSecretSecurePassword!123';
    const hash = await hashPassword(password);

    expect(hash).toMatch(/^\$argon2id\$/);
    const valid = await verifyPassword(hash, password);
    expect(valid).toBe(true);

    const invalid = await verifyPassword(hash, 'wrongPassword');
    expect(invalid).toBe(false);
  });

  it('generates secure random URL-safe tokens', () => {
    const token1 = generateSecureToken();
    const token2 = generateSecureToken();
    expect(token1).toHaveLength(43); // 32 bytes in base64url is 43 chars
    expect(token1).not.toBe(token2);
    expect(token1).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('hashes tokens with SHA-256 for secure storage', () => {
    const token = 'my-invitation-token-12345';
    const hash1 = hashToken(token);
    const hash2 = hashToken(token);
    expect(hash1).toBe(hash2);
    expect(hash1).toHaveLength(64); // SHA-256 hex is 64 chars
  });

  it('encrypts and decrypts sensitive values at rest with AES-256-GCM', () => {
    const secretKey = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const sensitive = 'my-gmail-app-password-xyz';
    const encrypted = encryptAtRest(sensitive, secretKey);

    expect(encrypted).not.toContain(sensitive);
    expect(encrypted.split(':')).toHaveLength(3);

    const decrypted = decryptAtRest(encrypted, secretKey);
    expect(decrypted).toBe(sensitive);
  });

  it('fails decryption if ciphertext or auth tag is tampered', () => {
    const secretKey = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const sensitive = 'my-gmail-app-password-xyz';
    const encrypted = encryptAtRest(sensitive, secretKey);

    const [iv, tag, cipher] = encrypted.split(':');
    const tampered = `${iv}:${tag}:${cipher.slice(0, -2)}aa`;

    expect(() => decryptAtRest(tampered, secretKey)).toThrow();
  });

  it('verifies PKCE S256 code challenge correctly', () => {
    // RFC 7636 Appendix B test vector
    // code_verifier = dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk
    // code_challenge = E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM
    const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    const challenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

    expect(verifyPkceS256(verifier, challenge)).toBe(true);
    expect(verifyPkceS256('invalid-verifier', challenge)).toBe(false);
  });
});
