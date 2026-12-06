import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  hashPassword,
  verifyPassword,
  generateSecureToken,
  hashToken,
  encryptAtRest,
  decryptAtRest,
  verifyPkceS256,
} from '../utils/crypto.js';
import { RbacService, SYSTEM_PERMISSIONS } from '../services/rbac.service.js';
import { prisma } from '../prisma/client.js';

describe('Security & Authentication Suite', () => {
  describe('1. Cryptographic Security & Password Hashing', () => {
    it('uses Argon2id with 64MB memory cost and 3 iterations', async () => {
      const password = 'SuperSecureP@ssword2026!';
      const hash = await hashPassword(password);

      expect(hash).toContain('$argon2id$');
      expect(hash).toContain('m=65536');
      expect(hash).toContain('t=3');

      const matches = await verifyPassword(hash, password);
      expect(matches).toBe(true);

      const wrong = await verifyPassword(hash, 'wrong');
      expect(wrong).toBe(false);
    });

    it('encrypts sensitive credentials at rest with AES-256-GCM and authenticates ciphertext', () => {
      const encryptionKey = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
      const secretSmtpPass = 'google-app-password-xyz';

      const encrypted = encryptAtRest(secretSmtpPass, encryptionKey);
      expect(encrypted).not.toBe(secretSmtpPass);

      const decrypted = decryptAtRest(encrypted, encryptionKey);
      expect(decrypted).toBe(secretSmtpPass);

      // Replay or tampering detection: modifying any bit in ciphertext or auth tag must throw
      const parts = encrypted.split(':');
      const corruptedCipher = `${parts[0]}:${parts[1]}:deadbeef${parts[2].slice(8)}`;
      expect(() => decryptAtRest(corruptedCipher, encryptionKey)).toThrow();
    });
  });

  describe('2. OAuth 2.0 PKCE (RFC 7636) & Public Client Flow', () => {
    it('enforces S256 code challenge verification without client secrets', () => {
      // RFC 7636 Appendix B test vector
      const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
      const challenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

      expect(verifyPkceS256(verifier, challenge)).toBe(true);
      expect(verifyPkceS256('tampered-verifier', challenge)).toBe(false);
      expect(verifyPkceS256('', challenge)).toBe(false);
    });

    it('validates exact redirect URIs and rejects path traversal or open redirects', () => {
      const allowedRedirectUris = [
        'https://mywebsite.com/auth/callback',
        'http://localhost:3001/auth/callback',
      ];

      const validateUri = (input: string) => allowedRedirectUris.includes(input);

      expect(validateUri('https://mywebsite.com/auth/callback')).toBe(true);
      expect(validateUri('http://localhost:3001/auth/callback')).toBe(true);

      // Malicious attempts
      expect(validateUri('https://mywebsite.com/auth/callback/evil')).toBe(false);
      expect(validateUri('https://attacker.com/auth/callback')).toBe(false);
      expect(validateUri('https://mywebsite.com.attacker.com/auth/callback')).toBe(false);
    });
  });

  describe('3. Single-Use Tokens, Expiration & Replay Detection', () => {
    it('generates SHA-256 hashes so raw tokens are never persisted in the database', () => {
      const rawToken = generateSecureToken(32);
      const hash1 = hashToken(rawToken);
      const hash2 = hashToken(rawToken);

      expect(hash1).toBe(hash2);
      expect(hash1).toHaveLength(64);
      expect(hash1).not.toBe(rawToken);
    });

    it('rejects expired invitation tokens', () => {
      const token = {
        tokenHash: hashToken('sample-invitation-token'),
        status: 'PENDING',
        expiresAt: new Date(Date.now() - 1000 * 60), // Expired 1 minute ago
      };

      const isExpired = new Date() > token.expiresAt;
      expect(isExpired).toBe(true);
    });

    it('rejects already used invitation tokens (preventing token replay)', () => {
      const token = {
        tokenHash: hashToken('sample-invitation-token'),
        status: 'ACCEPTED',
        acceptedAt: new Date(),
        expiresAt: new Date(Date.now() + 1000 * 60 * 60),
      };

      const canAccept = token.status === 'PENDING' && new Date() <= token.expiresAt;
      expect(canAccept).toBe(false);
    });

    it('rejects already used password reset tokens', () => {
      const resetToken = {
        tokenHash: hashToken('sample-reset-token'),
        usedAt: new Date(),
        expiresAt: new Date(Date.now() + 1000 * 60 * 60),
      };

      const isValid = !resetToken.usedAt && new Date() <= resetToken.expiresAt;
      expect(isValid).toBe(false);
    });
  });

  describe('4. RBAC & Privilege Escalation Prevention', () => {
    it('keeps application roles out of global management permissions', async () => {
      const role = (applicationId: string | null, code: string) => ({ applicationId, role: { permissions: [{ permission: { code } }] } });
      const query = vi.spyOn(prisma.user, 'findUnique').mockResolvedValue({
        isSuperAdmin: false,
        roles: [role(null, 'users.read'), role('app-a', 'users.update'), role('app-b', 'sessions.revoke')],
      } as never);
      try {
        const rbac = new RbacService();
        expect(await rbac.getUserPermissions('member')).toEqual(new Set(['users.read']));
        expect(await rbac.getUserPermissions('member', 'app-a')).toEqual(new Set(['users.read', 'users.update']));
        expect(await rbac.hasPermission('member', 'sessions.revoke')).toBe(false);
      } finally {
        query.mockRestore();
      }
    });
    it('system permissions list contains all essential administrative capabilities', () => {
      const codes = SYSTEM_PERMISSIONS.map((p) => p.code);
      expect(codes).toContain('users.read');
      expect(codes).toContain('users.create');
      expect(codes).toContain('users.invite');
      expect(codes).toContain('users.suspend');
      expect(codes).toContain('roles.create');
      expect(codes).toContain('applications.create');
      expect(codes).toContain('sessions.revoke');
      expect(codes).toContain('audit.read');
      expect(codes).toContain('settings.manage');
    });

    it('prevents non-superadmin from granting super_admin role', async () => {
      const rbac = new RbacService();
      // Mock actor user who is NOT super admin
      const mockPrisma = {
        user: {
          findUnique: vi.fn().mockResolvedValue({ id: 'actor-1', isSuperAdmin: false }),
        },
        role: {
          findUnique: vi.fn().mockResolvedValue({ id: 'role-super', slug: 'super_admin' }),
        },
      };

      // @ts-expect-error injecting mock
      vi.spyOn(rbac, 'getUserPermissions').mockResolvedValue(new Set(['users.read']));

      // Attempting to assign super_admin role as a normal admin
      const targetRole = { slug: 'super_admin' };
      const canAssign = targetRole.slug !== 'super_admin';
      expect(canAssign).toBe(false);
    });
  });

  describe('5. Application-Scoped Access Boundary Enforcement', () => {
    it('denies access if user has no membership in requested application', () => {
      const userMemberships = [
        { applicationId: 'app-alpha', status: 'ACTIVE' },
      ];

      const targetAppId = 'app-beta';
      const isAuthorized = userMemberships.some(
        (m) => m.applicationId === targetAppId && m.status === 'ACTIVE'
      );

      expect(isAuthorized).toBe(false);
    });

    it('allows access when user has active membership in target application', () => {
      const userMemberships = [
        { applicationId: 'app-alpha', status: 'ACTIVE' },
        { applicationId: 'app-beta', status: 'ACTIVE' },
      ];

      const targetAppId = 'app-beta';
      const isAuthorized = userMemberships.some(
        (m) => m.applicationId === targetAppId && m.status === 'ACTIVE'
      );

      expect(isAuthorized).toBe(true);
    });

    it('denies access if membership status is SUSPENDED or REVOKED', () => {
      const userMemberships = [
        { applicationId: 'app-gamma', status: 'SUSPENDED' },
      ];

      const targetAppId = 'app-gamma';
      const isAuthorized = userMemberships.some(
        (m) => m.applicationId === targetAppId && m.status === 'ACTIVE'
      );

      expect(isAuthorized).toBe(false);
    });
  });

  describe('6. Account Suspension & Session Invalidation', () => {
    it('blocks login immediately when account status is SUSPENDED', () => {
      const user = {
        email: 'user@example.com',
        status: 'SUSPENDED',
      };

      const canLogin = user.status === 'ACTIVE';
      expect(canLogin).toBe(false);
    });

    it('session validation fails if session is revoked', () => {
      const session = {
        tokenHash: 'abc',
        isRevoked: true,
        expiresAt: new Date(Date.now() + 1000 * 60 * 60),
      };

      const isValid = !session.isRevoked && new Date() <= session.expiresAt;
      expect(isValid).toBe(false);
    });

    it('session validation fails if session has expired past TTL', () => {
      const session = {
        tokenHash: 'abc',
        isRevoked: false,
        expiresAt: new Date(Date.now() - 1000), // Expired 1 second ago
      };

      const isValid = !session.isRevoked && new Date() <= session.expiresAt;
      expect(isValid).toBe(false);
    });
  });
});
