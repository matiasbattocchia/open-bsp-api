import { prisma } from '../prisma/client.js';
import { generateSecureToken, hashToken, hashPassword, verifyPassword } from '../utils/crypto.js';
import { emailService } from './email.service.js';
import { rbacService } from './rbac.service.js';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { InvitationStatus, UserStatus } from '@prisma/client';

export interface CreateInvitationInput {
  email: string;
  applicationId: string;
  roleId: string;
  invitedById: string;
  expiresInDays?: number;
}

export interface BulkInvitationInput {
  emails: string[];
  applicationId: string;
  roleId: string;
  invitedById: string;
  expiresInDays?: number;
}

export class InvitationService {
  /**
   * Create and send a single invitation
   */
  public async createInvitation(input: CreateInvitationInput): Promise<{ id: string; email: string; token: string }> {
    const email = input.email.trim().toLowerCase();

    // 1. Verify caller has privilege to assign this role (prevent privilege escalation)
    const roleValidation = await rbacService.validateRoleAssignment(input.invitedById, input.roleId);
    if (!roleValidation.valid) {
      throw new Error(roleValidation.reason || 'Unauthorized to assign this role');
    }

    // 2. Verify application exists and is active
    const application = await prisma.application.findUnique({
      where: { id: input.applicationId },
    });
    if (!application || application.status !== 'ACTIVE') {
      throw new Error('Target application does not exist or is inactive');
    }

    // 3. Check role exists
    const role = await prisma.role.findUnique({
      where: { id: input.roleId },
    });
    if (!role) {
      throw new Error('Target role does not exist');
    }

    // 4. Check if user already exists with active membership in this application
    const existingUser = await prisma.user.findUnique({
      where: { email },
      include: { memberships: true },
    });

    if (existingUser && existingUser.memberships.some((m) => m.applicationId === input.applicationId && m.status === 'ACTIVE')) {
      throw new Error(`User with email ${email} already has an active account in this application`);
    }

    // 5. Revoke any pending invitations for the same email and application
    await prisma.invitation.updateMany({
      where: {
        email,
        applicationId: input.applicationId,
        status: InvitationStatus.PENDING,
      },
      data: {
        status: InvitationStatus.REVOKED,
      },
    });

    // 6. Generate cryptographically secure token & SHA-256 hash
    const rawToken = generateSecureToken(32);
    const tokenHash = hashToken(rawToken);

    const expiresInDays = input.expiresInDays || 7;
    const expiresAt = new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000);

    const invitation = await prisma.invitation.create({
      data: {
        email,
        tokenHash,
        applicationId: input.applicationId,
        roleId: input.roleId,
        invitedById: input.invitedById,
        status: InvitationStatus.PENDING,
        expiresAt,
      },
    });

    // 7. Send invitation email via Gmail SMTP (background job with retry)
    const invitationUrl = `${config.FRONTEND_URL}/accept-invitation?token=${rawToken}`;
    const formattedExpires = expiresAt.toLocaleDateString('en-US', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });

    emailService
      .sendTemplatedEmail({
        to: email,
        templateType: 'INVITATION',
        variables: {
          appName: application.name,
          roleName: role.name,
          invitationUrl,
          expiresAt: formattedExpires,
        },
      })
      .catch((err) => {
        logger.error({ err, invitationId: invitation.id, email }, 'Failed to dispatch invitation email');
      });

    // 8. Log audit trail
    await prisma.auditLog.create({
      data: {
        userId: input.invitedById,
        applicationId: input.applicationId,
        action: 'invitation.created',
        details: {
          invitationId: invitation.id,
          recipientEmail: email,
          roleId: input.roleId,
          roleName: role.name,
          expiresAt: expiresAt.toISOString(),
        },
      },
    });

    return { id: invitation.id, email, token: rawToken };
  }

  /**
   * Bulk invitations
   */
  public async createBulkInvitations(input: BulkInvitationInput) {
    const results: Array<{ email: string; success: boolean; error?: string }> = [];

    for (const email of input.emails) {
      try {
        await this.createInvitation({
          email,
          applicationId: input.applicationId,
          roleId: input.roleId,
          invitedById: input.invitedById,
          expiresInDays: input.expiresInDays,
        });
        results.push({ email, success: true });
      } catch (err: unknown) {
        results.push({
          email,
          success: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return results;
  }

  /**
   * Resend an invitation with a fresh token
   */
  public async resendInvitation(invitationId: string, actorId: string): Promise<{ token: string }> {
    const invitation = await prisma.invitation.findUnique({
      where: { id: invitationId },
      include: { application: true, role: true },
    });

    if (!invitation) {
      throw new Error('Invitation not found');
    }

    if (invitation.status === InvitationStatus.ACCEPTED) {
      throw new Error('Cannot resend an invitation that has already been accepted');
    }

    // Validate actor
    const roleValidation = await rbacService.validateRoleAssignment(actorId, invitation.roleId);
    if (!roleValidation.valid) {
      throw new Error(roleValidation.reason || 'Unauthorized to manage this invitation');
    }

    // Refresh token and expiration
    const rawToken = generateSecureToken(32);
    const tokenHash = hashToken(rawToken);
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    await prisma.invitation.update({
      where: { id: invitationId },
      data: {
        tokenHash,
        status: InvitationStatus.PENDING,
        expiresAt,
      },
    });

    const invitationUrl = `${config.FRONTEND_URL}/accept-invitation?token=${rawToken}`;
    const formattedExpires = expiresAt.toLocaleDateString('en-US', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });

    emailService
      .sendTemplatedEmail({
        to: invitation.email,
        templateType: 'INVITATION',
        variables: {
          appName: invitation.application.name,
          roleName: invitation.role.name,
          invitationUrl,
          expiresAt: formattedExpires,
        },
      })
      .catch((err) => {
        logger.error({ err, invitationId }, 'Failed to dispatch resent invitation email');
      });

    await prisma.auditLog.create({
      data: {
        userId: actorId,
        applicationId: invitation.applicationId,
        action: 'invitation.resent',
        details: { invitationId, recipientEmail: invitation.email },
      },
    });

    return { token: rawToken };
  }

  /**
   * Revoke an invitation
   */
  public async revokeInvitation(invitationId: string, actorId: string): Promise<void> {
    const invitation = await prisma.invitation.findUnique({
      where: { id: invitationId },
    });

    if (!invitation) {
      throw new Error('Invitation not found');
    }

    if (invitation.status === InvitationStatus.ACCEPTED) {
      throw new Error('Cannot revoke an already accepted invitation');
    }

    await prisma.invitation.update({
      where: { id: invitationId },
      data: { status: InvitationStatus.REVOKED },
    });

    await prisma.auditLog.create({
      data: {
        userId: actorId,
        applicationId: invitation.applicationId,
        action: 'invitation.revoked',
        details: { invitationId, recipientEmail: invitation.email },
      },
    });
  }

  /**
   * Validate invitation token and return preview data for UI
   */
  public async validateInvitationToken(rawToken: string) {
    const tokenHash = hashToken(rawToken);
    const invitation = await prisma.invitation.findUnique({
      where: { tokenHash },
      include: {
        application: {
          select: { id: true, name: true, logoUrl: true, description: true },
        },
        role: {
          select: { id: true, name: true, description: true },
        },
      },
    });

    if (!invitation) {
      return { valid: false, reason: 'Invalid or unknown invitation token' };
    }

    if (invitation.status === InvitationStatus.ACCEPTED) {
      return { valid: false, reason: 'This invitation has already been accepted' };
    }

    if (invitation.status === InvitationStatus.REVOKED) {
      return { valid: false, reason: 'This invitation has been revoked by an administrator' };
    }

    if (new Date() > invitation.expiresAt) {
      // Mark as expired in DB
      await prisma.invitation.update({
        where: { id: invitation.id },
        data: { status: InvitationStatus.EXPIRED },
      });
      return { valid: false, reason: 'This invitation has expired' };
    }

    return {
      valid: true,
      invitation: {
        id: invitation.id,
        email: invitation.email,
        application: invitation.application,
        role: invitation.role,
        expiresAt: invitation.expiresAt,
      },
    };
  }

  /**
   * Accept invitation and create account with password
   * Executes in an ACID database transaction.
   */
  public async acceptInvitationWithPassword(rawToken: string, password: string, name?: string) {
    if (!password || password.length < 8) {
      throw new Error('Password must be at least 8 characters long');
    }

    const tokenHash = hashToken(rawToken);

    return await prisma.$transaction(async (tx) => {
      const invitation = await tx.invitation.findUnique({
        where: { tokenHash },
        include: { application: true, role: true },
      });

      if (!invitation || invitation.status !== InvitationStatus.PENDING) {
        throw new Error('Invitation is invalid, expired, or has already been used');
      }

      if (new Date() > invitation.expiresAt) {
        await tx.invitation.update({
          where: { id: invitation.id },
          data: { status: InvitationStatus.EXPIRED },
        });
        throw new Error('This invitation has expired');
      }

      const email = invitation.email.toLowerCase();
      const passwordHash = await hashPassword(password);

      // 1. Find or create user
      let user = await tx.user.findUnique({ where: { email } });

      if (!user) {
        user = await tx.user.create({
          data: {
            email,
            emailVerified: new Date(), // Invitation link confirms ownership of this email address
            passwordHash,
            name: name?.trim() || null,
            status: UserStatus.ACTIVE,
          },
        });
      } else {
        if (user.status !== UserStatus.ACTIVE || (user.passwordHash && !(await verifyPassword(user.passwordHash, password)))) {
          throw new Error('Enter your existing account password to accept this invitation');
        }
        // Update password if user existed without one
        const updateData: { passwordHash?: string; emailVerified?: Date; name?: string } = {};
        if (!user.passwordHash) {
          updateData.passwordHash = passwordHash;
        }
        if (!user.emailVerified) {
          updateData.emailVerified = new Date();
        }
        if (name && !user.name) {
          updateData.name = name.trim();
        }

        if (Object.keys(updateData).length > 0) {
          user = await tx.user.update({
            where: { id: user.id },
            data: updateData,
          });
        }
      }

      // 2. Create or activate application membership
      await tx.applicationMembership.upsert({
        where: {
          userId_applicationId: {
            userId: user.id,
            applicationId: invitation.applicationId,
          },
        },
        update: { status: 'ACTIVE' },
        create: {
          userId: user.id,
          applicationId: invitation.applicationId,
          status: 'ACTIVE',
        },
      });

      // 3. Assign role to user
      await tx.userRole.upsert({
        where: {
          userId_roleId_applicationId: {
            userId: user.id,
            roleId: invitation.roleId,
            applicationId: invitation.applicationId,
          },
        },
        update: {},
        create: {
          userId: user.id,
          roleId: invitation.roleId,
          applicationId: invitation.applicationId,
        },
      });

      // 4. Mark invitation as accepted
      const acceptedAt = new Date();
      const claimed = await tx.invitation.updateMany({
        where: { id: invitation.id, status: InvitationStatus.PENDING, expiresAt: { gt: acceptedAt } },
        data: {
          status: InvitationStatus.ACCEPTED,
          acceptedAt,
        },
      });
      if (claimed.count !== 1) {
        throw new Error('Invitation is invalid, expired, or has already been used');
      }

      // 5. Audit log
      await tx.auditLog.create({
        data: {
          userId: user.id,
          userEmail: email,
          applicationId: invitation.applicationId,
          action: 'invitation.accepted',
          details: {
            invitationId: invitation.id,
            roleId: invitation.roleId,
            roleName: invitation.role.name,
          },
        },
      });

      return {
        userId: user.id,
        email: user.email,
        name: user.name,
        applicationId: invitation.applicationId,
      };
    });
  }
}

export const invitationService = new InvitationService();
