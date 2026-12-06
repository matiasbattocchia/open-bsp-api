import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { config } from '../config/index.js';
import { prisma } from '../prisma/client.js';
import { requireAuth, requireSuperAdmin } from '../middleware/auth.middleware.js';
import { isOidcEnabled, setOidcEnabled } from '../oidc/runtime.js';
import { exportEncryptedBackup, importEncryptedBackup } from '../services/backup.service.js';

export const settingsRouter = Router();

settingsRouter.use(requireAuth);
settingsRouter.use(requireSuperAdmin);

const RATE_LIMIT_KEYS = [
  'rate_limit_window_ms',
  'rate_limit_max',
  'auth_rate_limit_max',
] as const;

async function loadRateLimitSettings() {
  const rows = await prisma.systemSetting.findMany({
    where: { key: { in: [...RATE_LIMIT_KEYS] } },
  });
  const map = new Map<string, number>(rows.map((r: { key: string; value: string }) => [r.key, Number(r.value)]));
  const pick = (key: string, fallback: number) => {
    const val = map.get(key);
    return typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : fallback;
  };

  return {
    windowMs: pick('rate_limit_window_ms', config.RATE_LIMIT_WINDOW_MS),
    max: pick('rate_limit_max', config.RATE_LIMIT_MAX),
    authMax: pick('auth_rate_limit_max', config.AUTH_RATE_LIMIT_MAX),
  };
}

settingsRouter.get('/rate-limit', async (_req: Request, res: Response) => {
  const rateLimit = await loadRateLimitSettings();
  res.json({ rateLimit });
});

settingsRouter.post('/rate-limit', async (req: Request, res: Response) => {
  const schema = z.object({
    windowMs: z.number().int().min(1000),
    max: z.number().int().min(1),
    authMax: z.number().int().min(1),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'windowMs must be >= 1000, and max / authMax must be >= 1.' });
    return;
  }

  const entries: Array<[string, string]> = [
    ['rate_limit_window_ms', String(parsed.data.windowMs)],
    ['rate_limit_max', String(parsed.data.max)],
    ['auth_rate_limit_max', String(parsed.data.authMax)],
  ];

  await Promise.all(
    entries.map(([key, value]) =>
      prisma.systemSetting.upsert({
        where: { key },
        update: { value },
        create: { key, value },
      })
    )
  );

  const rateLimit = await loadRateLimitSettings();
  res.json({ success: true, rateLimit });
});

settingsRouter.get('/oidc', (_req: Request, res: Response) => {
  res.json({ enabled: isOidcEnabled() });
});

settingsRouter.post('/oidc', async (req: Request, res: Response) => {
  const schema = z.object({ enabled: z.boolean() });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'enabled must be a boolean' });
    return;
  }

  const enabled = await setOidcEnabled(parsed.data.enabled);
  res.json({ success: true, enabled });
});

settingsRouter.get('/login-notifications', async (_req: Request, res: Response) => {
  const row = await prisma.systemSetting.findUnique({ where: { key: 'login_notifications_enabled' } });
  res.json({ enabled: row ? row.value !== 'false' : true });
});

settingsRouter.post('/login-notifications', async (req: Request, res: Response) => {
  const schema = z.object({ enabled: z.boolean() });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'enabled must be a boolean' });
    return;
  }

  await prisma.systemSetting.upsert({
    where: { key: 'login_notifications_enabled' },
    update: { value: parsed.data.enabled ? 'true' : 'false', description: 'Send email notifications on new logins' },
    create: {
      key: 'login_notifications_enabled',
      value: parsed.data.enabled ? 'true' : 'false',
      description: 'Send email notifications on new logins',
    },
  });

  res.json({ success: true, enabled: parsed.data.enabled });
});

settingsRouter.get('/require-admin-2fa', async (_req: Request, res: Response) => {
  const row = await prisma.systemSetting.findUnique({ where: { key: 'require_admin_2fa' } });
  res.json({ required: row?.value === 'true' });
});

settingsRouter.post('/require-admin-2fa', async (req: Request, res: Response) => {
  const schema = z.object({ required: z.boolean() });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'required must be a boolean' });
    return;
  }

  await prisma.systemSetting.upsert({
    where: { key: 'require_admin_2fa' },
    update: { value: parsed.data.required ? 'true' : 'false', description: 'Require 2FA for all administrators' },
    create: {
      key: 'require_admin_2fa',
      value: parsed.data.required ? 'true' : 'false',
      description: 'Require 2FA for all administrators',
    },
  });

  res.json({ success: true, required: parsed.data.required });
});

settingsRouter.get('/backup/export', async (req: Request, res: Response) => {
  const backup = await exportEncryptedBackup();
  await prisma.auditLog.create({
    data: {
      userId: req.user!.id,
      userEmail: req.user!.email,
      action: 'settings.backup_exported',
      ipAddress: req.ip,
    },
  });
  res.json({ backup });
});

settingsRouter.post('/backup/import', async (req: Request, res: Response) => {
  try {
    const raw = req.body?.backup ?? req.body;
    const summary = await importEncryptedBackup(raw);
    await prisma.auditLog.create({
      data: {
        userId: req.user!.id,
        userEmail: req.user!.email,
        action: 'settings.backup_imported',
        ipAddress: req.ip,
        details: summary as unknown as Record<string, number>,
      },
    });
    res.json({ success: true, summary });
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to import encrypted backup' });
  }
});
