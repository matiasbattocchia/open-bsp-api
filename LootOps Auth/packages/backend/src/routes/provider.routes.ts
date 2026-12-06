import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { prisma } from '../prisma/client.js';
import { config } from '../config/index.js';
import { encryptAtRest, decryptAtRest } from '../utils/crypto.js';
import { requireAuth, requireSuperAdmin } from '../middleware/auth.middleware.js';

export const providerRouter = Router();

providerRouter.use(requireAuth);
providerRouter.use(requireSuperAdmin);

// GET /api/v1/providers/config
providerRouter.get('/config', async (req: Request, res: Response) => {
  const settings = await prisma.systemSetting.findMany({
    where: {
      key: {
        in: [
          'oauth_google_enabled',
          'google_client_id',
          'google_client_secret_encrypted',
          'oauth_github_enabled',
          'github_client_id',
          'github_client_secret_encrypted',
        ],
      },
    },
  });

  const map = new Map(settings.map((s) => [s.key, s.value]));

  const googleEnabled = map.has('oauth_google_enabled')
    ? map.get('oauth_google_enabled') === 'true'
    : Boolean(config.GOOGLE_CLIENT_ID && config.GOOGLE_CLIENT_SECRET);

  const googleClientId = map.get('google_client_id') || config.GOOGLE_CLIENT_ID || '';
  const hasGoogleSecret = Boolean(map.get('google_client_secret_encrypted') || config.GOOGLE_CLIENT_SECRET);

  const githubEnabled = map.has('oauth_github_enabled')
    ? map.get('oauth_github_enabled') === 'true'
    : Boolean(config.GITHUB_CLIENT_ID && config.GITHUB_CLIENT_SECRET);

  const githubClientId = map.get('github_client_id') || config.GITHUB_CLIENT_ID || '';
  const hasGithubSecret = Boolean(map.get('github_client_secret_encrypted') || config.GITHUB_CLIENT_SECRET);

  res.json({
    google: {
      enabled: googleEnabled,
      clientId: googleClientId,
      hasSecret: hasGoogleSecret,
      redirectUri: new URL('/api/v1/auth/social/google/callback', config.FRONTEND_URL).href,
    },
    github: {
      enabled: githubEnabled,
      clientId: githubClientId,
      hasSecret: hasGithubSecret,
      redirectUri: new URL('/api/v1/auth/social/github/callback', config.FRONTEND_URL).href,
    },
  });
});

// POST /api/v1/providers/config
providerRouter.post('/config', async (req: Request, res: Response) => {
  const schema = z.object({
    provider: z.enum(['google', 'github']),
    enabled: z.boolean(),
    clientId: z.string().optional(),
    clientSecret: z.string().optional(),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.format() });
    return;
  }

  const { provider, enabled, clientId, clientSecret } = parsed.data;

  // Save enabled status
  await prisma.systemSetting.upsert({
    where: { key: `oauth_${provider}_enabled` },
    update: { value: String(enabled) },
    create: { key: `oauth_${provider}_enabled`, value: String(enabled), description: `${provider} OAuth Enabled` },
  });

  if (clientId !== undefined) {
    await prisma.systemSetting.upsert({
      where: { key: `${provider}_client_id` },
      update: { value: clientId },
      create: { key: `${provider}_client_id`, value: clientId, description: `${provider} Client ID` },
    });
  }

  if (clientSecret) {
    const encrypted = encryptAtRest(clientSecret, config.APP_ENCRYPTION_KEY);
    await prisma.systemSetting.upsert({
      where: { key: `${provider}_client_secret_encrypted` },
      update: { value: encrypted },
      create: { key: `${provider}_client_secret_encrypted`, value: encrypted, description: `${provider} Client Secret (Encrypted)` },
    });
  }

  await prisma.auditLog.create({
    data: {
      userId: req.user!.id,
      action: 'oauth_provider.updated',
      details: { provider, enabled },
    },
  });

  res.json({ success: true, message: `${provider.toUpperCase()} configuration updated successfully` });
});
