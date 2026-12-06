import { prisma } from '../prisma/client.js';
import { logger } from '../utils/logger.js';

export const SYSTEM_PERMISSIONS = [
  // Users
  { code: 'users.read', name: 'Read Users', category: 'users', description: 'View user list and user profiles' },
  { code: 'users.create', name: 'Create Users', category: 'users', description: 'Create user accounts directly' },
  { code: 'users.update', name: 'Update Users', category: 'users', description: 'Update user profiles, email, status' },
  { code: 'users.delete', name: 'Delete Users', category: 'users', description: 'Delete user accounts' },
  { code: 'users.invite', name: 'Invite Users', category: 'users', description: 'Generate and send invitations' },
  { code: 'users.suspend', name: 'Suspend Users', category: 'users', description: 'Suspend or disable user accounts' },

  // Roles
  { code: 'roles.read', name: 'Read Roles', category: 'roles', description: 'View available roles and permissions' },
  { code: 'roles.create', name: 'Create Roles', category: 'roles', description: 'Create custom roles' },
  { code: 'roles.update', name: 'Update Roles', category: 'roles', description: 'Modify custom roles and permission mappings' },
  { code: 'roles.delete', name: 'Delete Roles', category: 'roles', description: 'Delete custom roles' },

  // Applications
  { code: 'applications.read', name: 'Read Applications', category: 'applications', description: 'View registered applications' },
  { code: 'applications.create', name: 'Create Applications', category: 'applications', description: 'Register new applications' },
  { code: 'applications.update', name: 'Update Applications', category: 'applications', description: 'Modify application settings, redirect URIs' },
  { code: 'applications.delete', name: 'Delete Applications', category: 'applications', description: 'Delete applications' },

  // Sessions
  { code: 'sessions.read', name: 'Read Sessions', category: 'sessions', description: 'View active sessions' },
  { code: 'sessions.revoke', name: 'Revoke Sessions', category: 'sessions', description: 'Terminate user sessions' },

  // Audit & Settings
  { code: 'audit.read', name: 'Read Audit Logs', category: 'audit', description: 'View security events and audit trails' },
  { code: 'settings.manage', name: 'Manage Settings', category: 'settings', description: 'Manage SMTP, global auth & security settings' },
] as const;

export type PermissionCode = (typeof SYSTEM_PERMISSIONS)[number]['code'];

export class RbacService {
  /**
   * Get global permissions and, when supplied, permissions for the specified application.
   */
  public async getUserPermissions(userId: string, applicationId?: string): Promise<Set<string>> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: {
        roles: {
          include: {
            role: {
              include: {
                permissions: {
                  include: {
                    permission: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!user) return new Set();

    // Super Admin has all system permissions globally
    if (user.isSuperAdmin) {
      return new Set(SYSTEM_PERMISSIONS.map((p) => p.code));
    }

    const granted = new Set<string>();

    for (const userRole of user.roles) {
      // Role is applicable if it is global (applicationId is null) or matches requested applicationId
      if (!userRole.applicationId || userRole.applicationId === applicationId) {
        for (const rp of userRole.role.permissions) {
          granted.add(rp.permission.code);
        }
      }
    }

    return granted;
  }

  /**
   * Check if a user has a specific permission
   */
  public async hasPermission(userId: string, permissionCode: string, applicationId?: string): Promise<boolean> {
    const permissions = await this.getUserPermissions(userId, applicationId);
    return permissions.has(permissionCode);
  }

  /**
   * Check if user is Super Admin
   */
  public async isSuperAdmin(userId: string): Promise<boolean> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { isSuperAdmin: true },
    });
    return Boolean(user?.isSuperAdmin);
  }

  /**
   * Validate that the actor has rights to assign the given role.
   * Prevents privilege escalation: non-super-admins cannot assign super admin role
   * or grant roles containing permissions they themselves do not possess.
   */
  public async validateRoleAssignment(actorId: string, targetRoleId: string): Promise<{ valid: boolean; reason?: string }> {
    const actor = await prisma.user.findUnique({ where: { id: actorId } });
    if (!actor) return { valid: false, reason: 'Actor not found' };

    if (actor.isSuperAdmin) return { valid: true };

    const targetRole = await prisma.role.findUnique({
      where: { id: targetRoleId },
      include: { permissions: { include: { permission: true } } },
    });

    if (!targetRole) return { valid: false, reason: 'Target role not found' };

    // Cannot assign super_admin or roles with isSystem if actor is not super admin
    if (targetRole.slug === 'super_admin') {
      logger.warn({ actorId, targetRoleId }, 'Privilege escalation attempt: non-superadmin attempted to assign super_admin role');
      return { valid: false, reason: 'Only Super Admins can grant Super Admin privileges' };
    }

    // Actor must possess all permissions that the target role grants
    const actorPermissions = await this.getUserPermissions(actorId, targetRole.applicationId ?? undefined);
    for (const rp of targetRole.permissions) {
      if (!actorPermissions.has(rp.permission.code)) {
        logger.warn(
          { actorId, missingPermission: rp.permission.code },
          'Privilege escalation attempt: actor lacks permission granted by target role'
        );
        return {
          valid: false,
          reason: `Privilege escalation blocked: you do not possess permission '${rp.permission.code}'`,
        };
      }
    }

    return { valid: true };
  }

  /**
   * Seed default system roles and permissions
   */
  public async seedRolesAndPermissions(): Promise<void> {
    logger.info('Seeding system permissions and default roles...');

    // 1. Upsert all system permissions
    for (const perm of SYSTEM_PERMISSIONS) {
      await prisma.permission.upsert({
        where: { code: perm.code },
        update: { name: perm.name, category: perm.category, description: perm.description },
        create: { code: perm.code, name: perm.name, category: perm.category, description: perm.description },
      });
    }

    const allPermissions = await prisma.permission.findMany();
    const permMap = new Map(allPermissions.map((p) => [p.code, p.id]));

    // 2. Define default roles
    const defaultRoles = [
      {
        slug: 'super_admin',
        name: 'Super Admin',
        description: 'Complete platform administration with all permissions',
        isSystem: true,
        permissions: SYSTEM_PERMISSIONS.map((p) => p.code),
      },
      {
        slug: 'admin',
        name: 'Admin',
        description: 'Application administration and user management',
        isSystem: true,
        permissions: [
          'users.read',
          'users.create',
          'users.update',
          'users.invite',
          'users.suspend',
          'roles.read',
          'applications.read',
          'applications.update',
          'sessions.read',
          'sessions.revoke',
          'audit.read',
        ],
      },
      {
        slug: 'moderator',
        name: 'Moderator',
        description: 'View users and manage basic session/moderation states',
        isSystem: true,
        permissions: ['users.read', 'users.suspend', 'sessions.read', 'sessions.revoke', 'audit.read'],
      },
      {
        slug: 'user',
        name: 'User',
        description: 'Standard end-user with access to authorized applications',
        isSystem: true,
        permissions: [],
      },
    ];

    for (const roleDef of defaultRoles) {
      const existingRole = await prisma.role.findFirst({
        where: {
          slug: roleDef.slug,
          applicationId: null,
        },
      });

      const role = existingRole
        ? await prisma.role.update({
            where: { id: existingRole.id },
            data: {
              name: roleDef.name,
              description: roleDef.description,
              isSystem: roleDef.isSystem,
            },
          })
        : await prisma.role.create({
            data: {
              slug: roleDef.slug,
              name: roleDef.name,
              description: roleDef.description,
              isSystem: roleDef.isSystem,
              applicationId: null,
            },
          });

      // Clear existing permissions and set new
      await prisma.rolePermission.deleteMany({ where: { roleId: role.id } });

      const rolePermsToCreate = roleDef.permissions
        .map((code) => {
          const permId = permMap.get(code);
          return permId ? { roleId: role.id, permissionId: permId } : null;
        })
        .filter((item): item is { roleId: string; permissionId: string } => item !== null);

      if (rolePermsToCreate.length > 0) {
        await Promise.all(
          rolePermsToCreate.map((rp) =>
            prisma.rolePermission.upsert({
              where: { roleId_permissionId: rp },
              update: {},
              create: rp,
            })
          )
        );
      }
    }

    logger.info('System permissions and roles successfully initialized');
  }
}

export const rbacService = new RbacService();
