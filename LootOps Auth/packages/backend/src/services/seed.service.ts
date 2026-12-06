import { ApplicationStatus, EmailTemplateType, RegistrationMode } from '@prisma/client';
import { prisma } from '../prisma/client.js';
import { rbacService } from './rbac.service.js';
import { DEFAULT_TEMPLATES, isLegacyEmailTemplate } from './email.service.js';
import { logger } from '../utils/logger.js';

export interface SeedOptions {
  overwrite?: boolean;
}

const DEFAULT_APPLICATION_DATA = {
  name: 'Default Demo Application',
  allowedRedirectUris: ['http://localhost:3001/auth/callback', 'https://mywebsite.com/auth/callback'],
  allowedPostLogoutRedirectUris: [
    'http://localhost:3001',
    'http://localhost:3001/',
    'https://mywebsite.com',
    'https://mywebsite.com/',
  ],
  allowedWebOrigins: ['http://localhost:3001', 'https://mywebsite.com'],
  isPublic: true,
  status: ApplicationStatus.ACTIVE,
  registrationMode: RegistrationMode.INVITE_ONLY,
};

const DEFAULT_SETTINGS = [
  { key: 'site_name', value: 'Auth Platform', description: 'Name of the authentication authority' },
  { key: 'allow_public_registration', value: 'false', description: 'Global registration policy (invite-only by default)' },
  { key: 'session_timeout_minutes', value: '43200', description: 'Global session duration (30 days)' },
  { key: 'enforce_mfa', value: 'false', description: 'Enforce multi-factor authentication' },
];

/**
 * Seed roles, default email templates, default OIDC client application, and system settings.
 * When overwrite is false (startup auto-seed), existing application and setting records are preserved.
 */
export async function seedDefaultData({ overwrite = false }: SeedOptions = {}): Promise<void> {
  await rbacService.seedRolesAndPermissions();

  for (const [key, { subject, htmlBody, textBody }] of Object.entries(DEFAULT_TEMPLATES)) {
    const type = key as EmailTemplateType;
    const content = { subject, htmlBody, textBody };
    const existing = await prisma.emailTemplate.upsert({
      where: { type },
      update: {},
      create: { type, ...content },
    });
    if (isLegacyEmailTemplate(type, existing)) {
      await prisma.emailTemplate.updateMany({
        where: { type, subject: existing.subject, htmlBody: existing.htmlBody, textBody: existing.textBody },
        data: content,
      });
    }
  }

  await prisma.application.upsert({
    where: { clientId: 'my-website' },
    update: overwrite ? DEFAULT_APPLICATION_DATA : {},
    create: {
      ...DEFAULT_APPLICATION_DATA,
      slug: 'default-demo-app',
      clientId: 'my-website',
      description: 'Default client application for testing OAuth 2.0 PKCE flow',
      sessionMaxAgeSec: 86400,
      accessTokenTtlSec: 3600,
      refreshTokenTtlSec: 2592000,
    },
  });

  await prisma.application.upsert({
    where: { clientId: 'test-login' },
    update: overwrite
      ? {
          name: 'Test Login',
          allowedRedirectUris: ['https://test-login.subhanh.com/auth/callback'],
          allowedPostLogoutRedirectUris: ['https://test-login.subhanh.com', 'https://test-login.subhanh.com/'],
          allowedWebOrigins: ['https://test-login.subhanh.com'],
          isPublic: true,
          status: ApplicationStatus.ACTIVE,
          registrationMode: RegistrationMode.INVITE_ONLY,
        }
      : {},
    create: {
      name: 'Test Login',
      slug: 'test-login',
      clientId: 'test-login',
      description: 'Test Login OIDC client application',
      isPublic: true,
      status: ApplicationStatus.ACTIVE,
      registrationMode: RegistrationMode.INVITE_ONLY,
      allowedRedirectUris: ['https://test-login.subhanh.com/auth/callback'],
      allowedPostLogoutRedirectUris: ['https://test-login.subhanh.com', 'https://test-login.subhanh.com/'],
      allowedWebOrigins: ['https://test-login.subhanh.com'],
      sessionMaxAgeSec: 86400,
      accessTokenTtlSec: 3600,
      refreshTokenTtlSec: 2592000,
    },
  });

  for (const s of DEFAULT_SETTINGS) {
    await prisma.systemSetting.upsert({
      where: { key: s.key },
      update: overwrite ? { value: s.value, description: s.description } : {},
      create: { key: s.key, value: s.value, description: s.description },
    });
  }

  logger.info('Default roles, templates, OIDC client, and settings ensured');
}
