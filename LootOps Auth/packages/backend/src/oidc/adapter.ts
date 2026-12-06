import { logger } from '../utils/logger.js';
import { prisma } from '../prisma/client.js';
import type { Adapter, AdapterPayload } from 'oidc-provider';

/**
 * Storage item with TTL
 */
interface StorageEntry {
  payload: AdapterPayload;
  expiresAt: number;
}

// In-process memory store for fast OIDC session & short-lived state,
// with automatic garbage collection of expired tokens.
const memoryStore = new Map<string, StorageEntry>();

export class OidcPrismaAdapter implements Adapter {
  name: string;

  constructor(name: string) {
    this.name = name;
  }

  private key(id: string): string {
    return `${this.name}:${id}`;
  }

  async upsert(id: string, payload: AdapterPayload, expiresIn: number): Promise<void> {
    const key = this.key(id);
    const expiresAt = Date.now() + expiresIn * 1000;
    memoryStore.set(key, { payload, expiresAt });
  }

  async find(id: string): Promise<AdapterPayload | undefined> {
    if (this.name === 'Client') {
      try {
        const app = await prisma.application.findUnique({ where: { clientId: id } });
        if (app && app.status === 'ACTIVE') {
          const toStringArray = (val: unknown): string[] =>
            Array.isArray(val) ? val.filter((v): v is string => typeof v === 'string') : [];
          const redirectUris = toStringArray(app.allowedRedirectUris);
          const webOrigins = toStringArray(app.allowedWebOrigins);
          const explicitLogoutUris = toStringArray(app.allowedPostLogoutRedirectUris);

          const postLogoutSet = new Set<string>(explicitLogoutUris);
          for (const uri of [...explicitLogoutUris, ...webOrigins, ...redirectUris]) {
            try {
              const origin = new URL(uri).origin;
              postLogoutSet.add(origin);
              postLogoutSet.add(`${origin}/`);
            } catch {
              // ignore invalid URLs
            }
          }

          return {
            client_id: app.clientId,
            client_name: app.name,
            token_endpoint_auth_method: 'none',
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            redirect_uris: redirectUris,
            post_logout_redirect_uris: Array.from(postLogoutSet),
            scope: 'openid email profile offline_access roles',
          };
        }
      } catch (err) {
        logger.error({ err, clientId: id }, 'Failed to load OIDC client from database');
      }
    }

    const key = this.key(id);
    const entry = memoryStore.get(key);

    if (!entry) return undefined;

    if (Date.now() > entry.expiresAt) {
      memoryStore.delete(key);
      return undefined;
    }

    return entry.payload;
  }

  async findByUserCode(userCode: string): Promise<AdapterPayload | undefined> {
    for (const [, entry] of memoryStore.entries()) {
      if (Date.now() <= entry.expiresAt && entry.payload.userCode === userCode) {
        return entry.payload;
      }
    }
    return undefined;
  }

  async findByUid(uid: string): Promise<AdapterPayload | undefined> {
    for (const [, entry] of memoryStore.entries()) {
      if (Date.now() <= entry.expiresAt && entry.payload.uid === uid) {
        return entry.payload;
      }
    }
    return undefined;
  }

  async consume(id: string): Promise<void> {
    const key = this.key(id);
    const entry = memoryStore.get(key);
    if (entry) {
      entry.payload.consumed = Math.floor(Date.now() / 1000);
    }
  }

  async destroy(id: string): Promise<void> {
    const key = this.key(id);
    memoryStore.delete(key);
  }

  async revokeByGrantId(grantId: string): Promise<void> {
    for (const [key, entry] of memoryStore.entries()) {
      if (entry.payload.grantId === grantId) {
        memoryStore.delete(key);
      }
    }
  }
}

// Clean up expired entries every 10 minutes
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of memoryStore.entries()) {
    if (now > entry.expiresAt) {
      memoryStore.delete(key);
    }
  }
}, 10 * 60 * 1000).unref();
