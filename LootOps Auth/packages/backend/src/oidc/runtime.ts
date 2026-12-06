import type Provider from 'oidc-provider';
import { config } from '../config/index.js';
import { prisma } from '../prisma/client.js';
import { logger } from '../utils/logger.js';
import { createOidcProvider } from './provider.js';

const SETTING_KEY = 'enable_oidc';

let oidcEnabled = config.ENABLE_OIDC;
let oidcProvider: Provider | null = null;
let oidcCallback: ReturnType<Provider['callback']> | null = null;
let initPromise: Promise<Provider> | null = null;

async function ensureProvider(): Promise<Provider> {
  if (oidcProvider) return oidcProvider;
  if (!initPromise) {
    logger.info('Initializing OpenID Connect Provider engine...');
    initPromise = createOidcProvider()
      .then((provider) => {
        oidcProvider = provider;
        oidcCallback = provider.callback();
        return provider;
      })
      .catch((err) => {
        initPromise = null;
        throw err;
      });
  }
  return initPromise;
}

export async function initOidcRuntime(): Promise<void> {
  try {
    const row = await prisma.systemSetting.findUnique({ where: { key: SETTING_KEY } });
    if (row) {
      oidcEnabled = row.value === 'true';
    }
  } catch (err) {
    logger.warn({ err }, 'Could not read enable_oidc setting from database; using config default');
  }

  if (oidcEnabled) {
    await ensureProvider();
  } else {
    logger.info('OpenID Connect Provider is disabled (enable_oidc=false)');
  }
}

export function isOidcEnabled(): boolean {
  return oidcEnabled;
}

export async function setOidcEnabled(enabled: boolean): Promise<boolean> {
  await prisma.systemSetting.upsert({
    where: { key: SETTING_KEY },
    update: { value: enabled ? 'true' : 'false', description: 'Enable OpenID Connect (OIDC) provider endpoints' },
    create: { key: SETTING_KEY, value: enabled ? 'true' : 'false', description: 'Enable OpenID Connect (OIDC) provider endpoints' },
  });

  if (enabled) {
    await ensureProvider();
  }
  oidcEnabled = enabled;
  logger.info({ enabled }, 'Updated OpenID Connect Provider state');
  return oidcEnabled;
}

export async function getOidcInstance(): Promise<{ provider: Provider; callback: ReturnType<Provider['callback']> }> {
  const provider = await ensureProvider();
  return { provider, callback: oidcCallback! };
}
