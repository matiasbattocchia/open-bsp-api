import { ApplicationStatus } from '@prisma/client';
import { config } from '../config/index.js';
import { prisma } from '../prisma/client.js';

function extractOrigin(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    return new URL(value.trim()).origin;
  } catch {
    return null;
  }
}

export function collectApplicationOrigins(app: {
  allowedWebOrigins?: unknown;
  allowedRedirectUris?: unknown;
}): Set<string> {
  const origins = new Set<string>();
  for (const list of [app.allowedWebOrigins, app.allowedRedirectUris]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const origin = extractOrigin(item);
      if (origin) origins.add(origin);
    }
  }
  return origins;
}

export function getPortalOrigin(): string | null {
  return extractOrigin(config.FRONTEND_URL);
}

/**
 * Checks whether a request Origin header is permitted:
 * - Always allows the Auth Portal origin (config.FRONTEND_URL)
 * - Allows origins registered on ACTIVE applications (allowedWebOrigins / allowedRedirectUris)
 * - When clientId is supplied, restricts external origins to that specific application
 */
export async function isOriginAllowed(origin: string, clientId?: string): Promise<boolean> {
  const normalized = extractOrigin(origin);
  if (!normalized) return false;

  const portalOrigin = getPortalOrigin();
  if (portalOrigin && normalized === portalOrigin) {
    return true;
  }

  if (clientId) {
    const app = await prisma.application.findUnique({
      where: { clientId },
      select: { status: true, allowedWebOrigins: true, allowedRedirectUris: true },
    });
    if (!app || app.status !== ApplicationStatus.ACTIVE) return false;
    return collectApplicationOrigins(app).has(normalized);
  }

  const apps = await prisma.application.findMany({
    where: { status: ApplicationStatus.ACTIVE },
    select: { allowedWebOrigins: true, allowedRedirectUris: true },
  });

  return apps.some((app) => collectApplicationOrigins(app).has(normalized));
}

/**
 * Resolves the target ACTIVE application from an explicit clientId or an external Origin header.
 * Returns null for same-origin Auth Portal requests without a clientId.
 */
export async function resolveApplicationForRequest(
  origin?: string,
  clientId?: string
): Promise<{ id: string; clientId: string; name: string } | null> {
  if (clientId) {
    const app = await prisma.application.findUnique({
      where: { clientId },
      select: { id: true, clientId: true, name: true, status: true },
    });
    return app && app.status === ApplicationStatus.ACTIVE ? { id: app.id, clientId: app.clientId, name: app.name } : null;
  }

  const normalized = extractOrigin(origin);
  if (!normalized) return null;

  const portalOrigin = getPortalOrigin();
  if (portalOrigin && normalized === portalOrigin) {
    return null;
  }

  const apps = await prisma.application.findMany({
    where: { status: ApplicationStatus.ACTIVE },
    select: { id: true, clientId: true, name: true, allowedWebOrigins: true, allowedRedirectUris: true },
  });

  const match = apps.find((app) => collectApplicationOrigins(app).has(normalized));
  return match ? { id: match.id, clientId: match.clientId, name: match.name } : null;
}
