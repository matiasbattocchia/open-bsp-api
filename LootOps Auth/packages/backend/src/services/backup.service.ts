import crypto from 'node:crypto';
import { config } from '../config/index.js';
import { prisma } from '../prisma/client.js';
import { decryptAtRest, encryptAtRest } from '../utils/crypto.js';

export interface EncryptedBackupEnvelope {
  format: 'lootops-auth-backup';
  version: 1;
  siteOrigin: string;
  createdAt: string;
  payload: string;
}

export interface BackupImportSummary {
  users: number;
  applications: number;
  roles: number;
  memberships: number;
  settings: number;
}

function getSiteOrigin(): string {
  return new URL(config.FRONTEND_URL).origin;
}

function getBackupSecretKey(): string {
  return crypto
    .createHash('sha256')
    .update(`backup:${getSiteOrigin()}:${config.APP_ENCRYPTION_KEY}:${config.SESSION_SECRET}`)
    .digest('hex');
}

export async function exportEncryptedBackup(): Promise<EncryptedBackupEnvelope> {
  const siteOrigin = getSiteOrigin();
  const createdAt = new Date().toISOString();

  const [
    users,
    userIdentities,
    applications,
    applicationMemberships,
    permissions,
    roles,
    rolePermissions,
    userRoles,
    smtpConfigurations,
    emailTemplates,
    systemSettings,
  ] = await Promise.all([
    prisma.user.findMany(),
    prisma.userIdentity.findMany(),
    prisma.application.findMany(),
    prisma.applicationMembership.findMany(),
    prisma.permission.findMany(),
    prisma.role.findMany(),
    prisma.rolePermission.findMany(),
    prisma.userRole.findMany(),
    prisma.sMTPConfiguration.findMany(),
    prisma.emailTemplate.findMany(),
    prisma.systemSetting.findMany(),
  ]);

  const data = {
    siteOrigin,
    createdAt,
    users,
    userIdentities,
    applications,
    applicationMemberships,
    permissions,
    roles,
    rolePermissions,
    userRoles,
    smtpConfigurations,
    emailTemplates,
    systemSettings,
  };

  const payload = encryptAtRest(JSON.stringify(data), getBackupSecretKey());
  return {
    format: 'lootops-auth-backup',
    version: 1,
    siteOrigin,
    createdAt,
    payload,
  };
}

export async function importEncryptedBackup(rawEnvelope: unknown): Promise<BackupImportSummary> {
  if (!rawEnvelope || typeof rawEnvelope !== 'object') {
    throw new Error('Invalid backup file format.');
  }

  const envelope = rawEnvelope as Partial<EncryptedBackupEnvelope>;
  if (envelope.format !== 'lootops-auth-backup' || envelope.version !== 1 || typeof envelope.payload !== 'string') {
    throw new Error('Unrecognized backup file format.');
  }

  const expectedOrigin = getSiteOrigin();
  if (envelope.siteOrigin !== expectedOrigin) {
    throw new Error('This backup belongs to a different website and cannot be decrypted here.');
  }

  let parsed: any;
  try {
    const plaintext = decryptAtRest(envelope.payload, getBackupSecretKey());
    parsed = JSON.parse(plaintext);
  } catch {
    throw new Error('Failed to decrypt backup. It may be corrupted or encrypted by another server.');
  }

  if (!parsed || parsed.siteOrigin !== expectedOrigin) {
    throw new Error('Backup origin verification failed.');
  }

  const asArray = (v: unknown): any[] => (Array.isArray(v) ? v : []);
  const permissions = asArray(parsed.permissions);
  const applications = asArray(parsed.applications);
  const roles = asArray(parsed.roles);
  const rolePermissions = asArray(parsed.rolePermissions);
  const users = asArray(parsed.users);
  const userIdentities = asArray(parsed.userIdentities);
  const userRoles = asArray(parsed.userRoles);
  const applicationMemberships = asArray(parsed.applicationMemberships);
  const smtpConfigurations = asArray(parsed.smtpConfigurations);
  const emailTemplates = asArray(parsed.emailTemplates);
  const systemSettings = asArray(parsed.systemSettings);

  await prisma.$transaction(async (tx) => {
    const permissionIdMap = new Map<string, string>();
    for (const p of permissions) {
      const saved = await tx.permission.upsert({
        where: { code: p.code },
        update: { name: p.name, category: p.category, description: p.description ?? null },
        create: { id: p.id, code: p.code, name: p.name, category: p.category, description: p.description ?? null },
      });
      permissionIdMap.set(p.id, saved.id);
    }

    const applicationIdMap = new Map<string, string>();
    for (const app of applications) {
      const existingApp = await tx.application.findFirst({
        where: { OR: [{ clientId: app.clientId }, { slug: app.slug }, { id: app.id }] },
      });
      const appData = {
        name: app.name,
        slug: app.slug,
        clientId: app.clientId,
        clientSecretHash: app.clientSecretHash ?? null,
        isPublic: Boolean(app.isPublic),
        requireTwoFactor: Boolean(app.requireTwoFactor),
        description: app.description ?? null,
        logoUrl: app.logoUrl ?? null,
        status: app.status,
        registrationMode: app.registrationMode,
        allowedRedirectUris: app.allowedRedirectUris ?? [],
        allowedPostLogoutRedirectUris: app.allowedPostLogoutRedirectUris ?? [],
        allowedWebOrigins: app.allowedWebOrigins ?? [],
        sessionMaxAgeSec: app.sessionMaxAgeSec ?? 86400,
        accessTokenTtlSec: app.accessTokenTtlSec ?? 3600,
        refreshTokenTtlSec: app.refreshTokenTtlSec ?? 2592000,
      };
      const saved = existingApp
        ? await tx.application.update({ where: { id: existingApp.id }, data: appData })
        : await tx.application.create({ data: { id: app.id, ...appData } });
      applicationIdMap.set(app.id, saved.id);
    }

    const roleIdMap = new Map<string, string>();
    for (const r of roles) {
      const mappedAppId = r.applicationId ? (applicationIdMap.get(r.applicationId) ?? null) : null;
      const existingRole = await tx.role.findFirst({
        where: {
          OR: [{ id: r.id }, { slug: r.slug, applicationId: mappedAppId }],
        },
      });
      const roleData = {
        name: r.name,
        slug: r.slug,
        description: r.description ?? null,
        isSystem: Boolean(r.isSystem),
        applicationId: mappedAppId,
      };
      const saved = existingRole
        ? await tx.role.update({ where: { id: existingRole.id }, data: roleData })
        : await tx.role.create({ data: { id: r.id, ...roleData } });
      roleIdMap.set(r.id, saved.id);
    }

    for (const rp of rolePermissions) {
      const mappedRoleId = roleIdMap.get(rp.roleId);
      const mappedPermId = permissionIdMap.get(rp.permissionId);
      if (!mappedRoleId || !mappedPermId) continue;

      await tx.rolePermission.upsert({
        where: { roleId_permissionId: { roleId: mappedRoleId, permissionId: mappedPermId } },
        update: {},
        create: { roleId: mappedRoleId, permissionId: mappedPermId },
      });
    }

    const userIdMap = new Map<string, string>();
    for (const u of users) {
      const saved = await tx.user.upsert({
        where: { email: u.email },
        update: {
          emailVerified: u.emailVerified ? new Date(u.emailVerified) : null,
          passwordHash: u.passwordHash ?? null,
          name: u.name ?? null,
          avatarUrl: u.avatarUrl ?? null,
          metadata: u.metadata ?? undefined,
          lastLoginAt: u.lastLoginAt ? new Date(u.lastLoginAt) : null,
          status: u.status,
          isSuperAdmin: Boolean(u.isSuperAdmin),
        },
        create: {
          id: u.id,
          email: u.email,
          emailVerified: u.emailVerified ? new Date(u.emailVerified) : null,
          passwordHash: u.passwordHash ?? null,
          name: u.name ?? null,
          avatarUrl: u.avatarUrl ?? null,
          metadata: u.metadata ?? undefined,
          lastLoginAt: u.lastLoginAt ? new Date(u.lastLoginAt) : null,
          status: u.status,
          isSuperAdmin: Boolean(u.isSuperAdmin),
        },
      });
      userIdMap.set(u.id, saved.id);
    }

    for (const idn of userIdentities) {
      const mappedUserId = userIdMap.get(idn.userId);
      if (!mappedUserId) continue;

      await tx.userIdentity.upsert({
        where: { provider_providerId: { provider: idn.provider, providerId: idn.providerId } },
        update: { userId: mappedUserId, email: idn.email, profile: idn.profile ?? undefined },
        create: {
          id: idn.id,
          userId: mappedUserId,
          provider: idn.provider,
          providerId: idn.providerId,
          email: idn.email,
          profile: idn.profile ?? undefined,
        },
      });
    }

    for (const ur of userRoles) {
      const mappedUserId = userIdMap.get(ur.userId);
      const mappedRoleId = roleIdMap.get(ur.roleId);
      if (!mappedUserId || !mappedRoleId) continue;
      const mappedAppId = ur.applicationId ? (applicationIdMap.get(ur.applicationId) ?? null) : null;

      const existingUr = await tx.userRole.findFirst({
        where: { userId: mappedUserId, roleId: mappedRoleId, applicationId: mappedAppId },
      });
      if (!existingUr) {
        await tx.userRole.create({
          data: { userId: mappedUserId, roleId: mappedRoleId, applicationId: mappedAppId },
        });
      }
    }

    for (const m of applicationMemberships) {
      const mappedUserId = userIdMap.get(m.userId);
      const mappedAppId = applicationIdMap.get(m.applicationId);
      if (!mappedUserId || !mappedAppId) continue;

      await tx.applicationMembership.upsert({
        where: { userId_applicationId: { userId: mappedUserId, applicationId: mappedAppId } },
        update: { status: m.status },
        create: { id: m.id, userId: mappedUserId, applicationId: mappedAppId, status: m.status },
      });
    }

    for (const smtp of smtpConfigurations) {
      await tx.sMTPConfiguration.upsert({
        where: { id: smtp.id },
        update: {
          host: smtp.host,
          port: smtp.port,
          secure: Boolean(smtp.secure),
          user: smtp.user,
          encryptedPassword: smtp.encryptedPassword,
          fromEmail: smtp.fromEmail,
          fromName: smtp.fromName,
          isActive: Boolean(smtp.isActive),
        },
        create: {
          id: smtp.id,
          host: smtp.host,
          port: smtp.port,
          secure: Boolean(smtp.secure),
          user: smtp.user,
          encryptedPassword: smtp.encryptedPassword,
          fromEmail: smtp.fromEmail,
          fromName: smtp.fromName,
          isActive: Boolean(smtp.isActive),
        },
      });
    }

    for (const tpl of emailTemplates) {
      await tx.emailTemplate.upsert({
        where: { type: tpl.type },
        update: { subject: tpl.subject, htmlBody: tpl.htmlBody, textBody: tpl.textBody },
        create: { id: tpl.id, type: tpl.type, subject: tpl.subject, htmlBody: tpl.htmlBody, textBody: tpl.textBody },
      });
    }

    for (const s of systemSettings) {
      await tx.systemSetting.upsert({
        where: { key: s.key },
        update: { value: s.value, description: s.description ?? null },
        create: { key: s.key, value: s.value, description: s.description ?? null },
      });
    }
  });

  return {
    users: users.length,
    applications: applications.length,
    roles: roles.length,
    memberships: applicationMemberships.length,
    settings: systemSettings.length,
  };
}
