import { createHash } from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { jwtVerify } from 'jose';
import { config } from '../config/index.js';
import { prisma } from '../prisma/client.js';
import { authService } from '../services/auth.service.js';
import { rbacService, type PermissionCode } from '../services/rbac.service.js';
import { logger } from '../utils/logger.js';

export interface AuthenticatedUser {
  id: string;
  email: string;
  name: string | null;
  status: string;
  isSuperAdmin: boolean;
  avatarUrl: string | null;
  emailVerified: Date | null;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
      sessionToken?: string;
    }
  }
}

const STORAGE_AUTH_URL = (process.env.STORAGE_AUTH_URL || 'https://storage.subhanh.com').replace(/\/+$/, '');
const EXTERNAL_TOKEN_CACHE_TTL_MS = 60_000;
const externalTokenCache = new Map<string, { user: AuthenticatedUser; expiresAt: number }>();

async function validateExternalBearerToken(token: string): Promise<AuthenticatedUser | null> {
  if (!token.includes('.')) return null;

  const cacheKey = createHash('sha256').update(token).digest('hex');
  const cached = externalTokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.user;
  }

  try {
    const res = await fetch(`${STORAGE_AUTH_URL}/auth/me`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      externalTokenCache.delete(cacheKey);
      return null;
    }
    const data = (await res.json()) as { profile?: Record<string, any> } & Record<string, any>;
    const p = data.profile ?? data;
    if (!p?.email && !p?.uid) return null;

    const role = String(p.role ?? '').toLowerCase();
    const user: AuthenticatedUser = {
      id: String(p.uid ?? ''),
      email: String(p.email ?? ''),
      name: p.name ?? null,
      status: 'ACTIVE',
      isSuperAdmin: role === 'admin' || role === 'super_admin' || role === 'superadmin',
      avatarUrl: p.avatar ?? null,
      emailVerified: p.createdAt ? new Date(p.createdAt) : null,
    };

    try {
      const existing = user.email
        ? await prisma.user.findUnique({ where: { email: user.email }, select: { id: true } })
        : null;
      if (existing) {
        user.id = existing.id;
      } else if (user.id) {
        await prisma.user.upsert({
          where: { id: user.id },
          update: { email: user.email, name: user.name, avatarUrl: user.avatarUrl, isSuperAdmin: user.isSuperAdmin },
          create: {
            id: user.id,
            email: user.email,
            name: user.name,
            avatarUrl: user.avatarUrl,
            isSuperAdmin: user.isSuperAdmin,
            status: 'ACTIVE',
          },
        });
      }
    } catch {
      // Ignore if DB is not ready yet
    }

    if (externalTokenCache.size > 500) {
      externalTokenCache.clear();
    }
    externalTokenCache.set(cacheKey, {
      user,
      expiresAt: Date.now() + EXTERNAL_TOKEN_CACHE_TTL_MS,
    });
    return user;
  } catch {
    return null;
  }
}

async function validateLocalJwtBearerToken(token: string): Promise<AuthenticatedUser | null> {
  if (!token.includes('.')) return null;
  try {
    const jwtKey = new TextEncoder().encode(config.SESSION_SECRET);
    const { payload } = await jwtVerify(token, jwtKey);
    const uid = String(payload.uid || payload.sub || '');
    if (!uid) return null;

    const user = await prisma.user.findUnique({
      where: { id: uid },
      select: {
        id: true,
        email: true,
        name: true,
        status: true,
        isSuperAdmin: true,
        avatarUrl: true,
        emailVerified: true,
      },
    });
    if (!user || user.status !== 'ACTIVE') return null;
    return user;
  } catch {
    return null;
  }
}

/**
 * Require valid session cookie or Bearer token
 */
export async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const cookieToken = req.cookies?.['auth_session'];
  const bearerToken = req.headers.authorization?.startsWith('Bearer ')
    ? req.headers.authorization.slice(7).trim()
    : undefined;

  if (!cookieToken && !bearerToken) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  try {
    if (cookieToken) {
      const cookieSession = await authService.validateSession(cookieToken);
      if (cookieSession) {
        req.user = cookieSession.user;
        req.sessionToken = cookieToken;
        next();
        return;
      }
    }

    if (bearerToken) {
      const bearerSession = await authService.validateSession(bearerToken);
      if (bearerSession) {
        req.user = bearerSession.user;
        req.sessionToken = bearerToken;
        next();
        return;
      }

      const localJwtUser = await validateLocalJwtBearerToken(bearerToken);
      if (localJwtUser) {
        req.user = localJwtUser;
        req.sessionToken = bearerToken;
        next();
        return;
      }

      const externalUser = await validateExternalBearerToken(bearerToken);
      if (externalUser) {
        req.user = externalUser;
        req.sessionToken = bearerToken;
        next();
        return;
      }
    }

    res.status(401).json({ error: 'Session expired or invalid' });
  } catch (err) {
    logger.error({ err }, 'Error in requireAuth middleware');
    res.status(500).json({ error: 'Internal server error validating session' });
  }
}

/**
 * Require Super Admin privilege
 */
export function requireSuperAdmin(req: Request, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  if (!req.user.isSuperAdmin) {
    res.status(403).json({ error: 'Super Admin access required' });
    return;
  }

  next();
}

/**
 * Require a specific RBAC permission
 */
export function requirePermission(permissionCode: PermissionCode) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    if (req.user.isSuperAdmin) {
      next();
      return;
    }

    const hasPerm = await rbacService.hasPermission(req.user.id, permissionCode);
    if (!hasPerm) {
      res.status(403).json({
        error: `Forbidden: Missing required permission '${permissionCode}'`,
      });
      return;
    }

    next();
  };
}
