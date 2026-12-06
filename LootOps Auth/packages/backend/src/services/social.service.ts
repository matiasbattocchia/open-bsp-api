import { prisma } from '../prisma/client.js';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { authService } from './auth.service.js';
import { generateSecureToken, hashToken } from '../utils/crypto.js';
import { UserStatus, InvitationStatus, type User } from '@prisma/client';

export interface SocialProfile {
  provider: 'google' | 'github';
  providerId: string;
  email: string;
  emailVerified: boolean;
  name?: string;
  avatarUrl?: string;
  rawProfile?: Record<string, unknown>;
}

export interface SocialLoginResult {
  sessionToken: string;
  session: any;
  user: {
    id: string;
    email: string;
    name: string | null;
    isSuperAdmin: boolean;
    avatarUrl: string | null;
    emailVerified: Date | null;
  };
}

export class SocialAuthService {
  /**
   * Check which providers are enabled for the login UI
   */
  public async getEnabledProviders(): Promise<{ google: boolean; github: boolean }> {
    try {
      const settings = await prisma.systemSetting.findMany({
        where: { key: { in: ['oauth_google_enabled', 'oauth_github_enabled', 'google_client_id', 'github_client_id'] } },
      });
      const map = new Map(settings.map((s) => [s.key, s.value]));

      const googleEnabled = map.has('oauth_google_enabled')
        ? map.get('oauth_google_enabled') === 'true'
        : Boolean(config.GOOGLE_CLIENT_ID);

      const githubEnabled = map.has('oauth_github_enabled')
        ? map.get('oauth_github_enabled') === 'true'
        : Boolean(config.GITHUB_CLIENT_ID);

      return { google: googleEnabled, github: githubEnabled };
    } catch {
      return {
        google: Boolean(config.GOOGLE_CLIENT_ID),
        github: Boolean(config.GITHUB_CLIENT_ID),
      };
    }
  }

  /**
   * Build Google OAuth authorization URL
   */
  public getGoogleAuthUrl(state: string, redirectUri: string): string {
    if (!config.GOOGLE_CLIENT_ID) {
      throw new Error('Google OAuth is not configured on this authentication server');
    }

    const params = new URLSearchParams({
      client_id: config.GOOGLE_CLIENT_ID,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid email profile',
      access_type: 'offline',
      state,
      prompt: 'select_account',
    });

    return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
  }

  /**
   * Build GitHub OAuth authorization URL
   */
  public getGithubAuthUrl(state: string, redirectUri: string): string {
    if (!config.GITHUB_CLIENT_ID) {
      throw new Error('GitHub OAuth is not configured on this authentication server');
    }

    const params = new URLSearchParams({
      client_id: config.GITHUB_CLIENT_ID,
      redirect_uri: redirectUri,
      scope: 'read:user user:email',
      state,
    });

    return `https://github.com/login/oauth/authorize?${params.toString()}`;
  }

  /**
   * Handle Google OAuth callback and exchange authorization code
   */
  public async handleGoogleCallback(code: string, redirectUri: string): Promise<SocialProfile> {
    if (!config.GOOGLE_CLIENT_ID || !config.GOOGLE_CLIENT_SECRET) {
      throw new Error('Google OAuth credentials not configured');
    }

    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: config.GOOGLE_CLIENT_ID,
        client_secret: config.GOOGLE_CLIENT_SECRET,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
      }),
    });

    if (!tokenRes.ok) {
      const errBody = await tokenRes.text();
      logger.error({ errBody }, 'Failed to exchange Google OAuth code');
      throw new Error('Failed to authenticate with Google');
    }

    const tokenData = (await tokenRes.json()) as any;
    const accessToken = tokenData.access_token;

    // Fetch userinfo
    const userRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (!userRes.ok) {
      throw new Error('Failed to retrieve user profile from Google');
    }

    const profile = (await userRes.json()) as any;

    return {
      provider: 'google',
      providerId: profile.sub,
      email: profile.email.toLowerCase(),
      emailVerified: Boolean(profile.email_verified),
      name: profile.name,
      avatarUrl: profile.picture,
      rawProfile: profile,
    };
  }

  /**
   * Handle GitHub OAuth callback and exchange authorization code
   */
  public async handleGithubCallback(code: string, redirectUri: string): Promise<SocialProfile> {
    if (!config.GITHUB_CLIENT_ID || !config.GITHUB_CLIENT_SECRET) {
      throw new Error('GitHub OAuth credentials not configured');
    }

    const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        client_id: config.GITHUB_CLIENT_ID,
        client_secret: config.GITHUB_CLIENT_SECRET,
        code,
        redirect_uri: redirectUri,
      }),
    });

    if (!tokenRes.ok) {
      throw new Error('Failed to exchange GitHub authorization code');
    }

    const tokenData = (await tokenRes.json()) as any;
    const accessToken = tokenData.access_token;
    if (!accessToken) {
      throw new Error(tokenData.error_description || 'No access token received from GitHub');
    }

    // Fetch user profile
    const userRes = await fetch('https://api.github.com/user', {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'User-Agent': 'AuthPlatform-Server',
      },
    });

    const userProfile = (await userRes.json()) as any;

    // Fetch verified emails
    const emailsRes = await fetch('https://api.github.com/user/emails', {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'User-Agent': 'AuthPlatform-Server',
      },
    });

    const emails = (await emailsRes.json()) as any;
    const primaryEmail = Array.isArray(emails)
      ? emails.find((e: any) => e.primary && e.verified)
      : null;

    if (!primaryEmail || !primaryEmail.email) {
      throw new Error('A verified email address is required on your GitHub account');
    }

    return {
      provider: 'github',
      providerId: String(userProfile.id),
      email: primaryEmail.email.toLowerCase(),
      emailVerified: true,
      name: userProfile.name || userProfile.login,
      avatarUrl: userProfile.avatar_url,
      rawProfile: userProfile,
    };
  }

  /**
   * Process social authentication, verify authorization, invitations, and link accounts
   */
  public async processSocialLogin(profile: SocialProfile, targetClientId?: string): Promise<SocialLoginResult> {
    // 1. Check if identity is already linked to a user
    const existingIdentity = await prisma.userIdentity.findUnique({
      where: {
        provider_providerId: {
          provider: profile.provider,
          providerId: profile.providerId,
        },
      },
      include: {
        user: true,
      },
    });

    let user: User | null | undefined = existingIdentity?.user;

    // 2. If identity not found, search by verified email
    if (!user) {
      if (!profile.emailVerified) {
        throw new Error(`Cannot link ${profile.provider} account: email address is unverified`);
      }

      const userByEmail = await prisma.user.findUnique({
        where: { email: profile.email },
      });

      if (userByEmail) {
        // Link identity to existing account if email is verified
        user = await prisma.$transaction(async (tx) => {
          await tx.userIdentity.create({
            data: {
              userId: userByEmail.id,
              provider: profile.provider,
              providerId: profile.providerId,
              email: profile.email,
              profile: profile.rawProfile as any,
            },
          });

          if (!userByEmail.avatarUrl && profile.avatarUrl) {
            await tx.user.update({
              where: { id: userByEmail.id },
              data: { avatarUrl: profile.avatarUrl },
            });
          }

          return userByEmail;
        });
      }
    }

    // 3. If user still does not exist: Check Invite-Only Registration requirement!
    if (!user) {
      const pendingInvitation = await prisma.invitation.findFirst({
        where: {
          email: profile.email,
          status: InvitationStatus.PENDING,
          expiresAt: { gt: new Date() },
        },
        include: { application: true, role: true },
      });

      const publicRegSetting = await prisma.systemSetting.findUnique({
        where: { key: 'allow_public_registration' },
      });
      const isPublicRegistrationAllowed = publicRegSetting?.value === 'true';

      if (!pendingInvitation && !isPublicRegistrationAllowed) {
        logger.warn(
          { email: profile.email, provider: profile.provider },
          'Social login rejected: user has not been invited to the platform'
        );
        throw new Error(
          'Registration is invite-only. You must be invited by an administrator before signing in with ' +
            profile.provider.toUpperCase()
        );
      }

      // Create new user via transaction
      user = await prisma.$transaction(async (tx) => {
        const newUser = await tx.user.create({
          data: {
            email: profile.email,
            emailVerified: new Date(),
            name: profile.name,
            avatarUrl: profile.avatarUrl,
            status: UserStatus.ACTIVE,
          },
        });

        // Create identity
        await tx.userIdentity.create({
          data: {
            userId: newUser.id,
            provider: profile.provider,
            providerId: profile.providerId,
            email: profile.email,
            profile: profile.rawProfile as any,
          },
        });

        // If registered via invitation, apply membership and role
        if (pendingInvitation) {
          await tx.applicationMembership.create({
            data: {
              userId: newUser.id,
              applicationId: pendingInvitation.applicationId,
              status: 'ACTIVE',
            },
          });

          await tx.userRole.create({
            data: {
              userId: newUser.id,
              roleId: pendingInvitation.roleId,
              applicationId: pendingInvitation.applicationId,
            },
          });

          await tx.invitation.update({
            where: { id: pendingInvitation.id },
            data: {
              status: InvitationStatus.ACCEPTED,
              acceptedAt: new Date(),
            },
          });
        }

        return newUser;
      });
    }

    if (!user) {
      throw new Error('Failed to resolve user account');
    }

    // 4. Verify user account status
    if (user.status === UserStatus.SUSPENDED) {
      throw new Error('Your account is suspended. Please contact support.');
    }
    if (user.status === UserStatus.DISABLED) {
      throw new Error('Your account is disabled.');
    }

    // 5. Application-specific access control check
    if (targetClientId) {
      const app = await prisma.application.findUnique({
        where: { clientId: targetClientId },
      });

      if (!app) {
        throw new Error(`Application ${targetClientId} not found`);
      }

      if (!user.isSuperAdmin) {
        const membership = await prisma.applicationMembership.findUnique({
          where: {
            userId_applicationId: {
              userId: user.id,
              applicationId: app.id,
            },
          },
        });

        if (!membership || membership.status !== 'ACTIVE') {
          throw new Error(`You are not authorized to access application '${app.name}'. Please contact an administrator.`);
        }
      }
    }

    // 6. Generate session
    const rawSessionToken = generateSecureToken(32);
    const tokenHash = hashToken(rawSessionToken);
    const session = await prisma.session.create({
      data: {
        userId: user.id,
        tokenHash,
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      },
    });

    return {
      sessionToken: rawSessionToken,
      session,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        isSuperAdmin: user.isSuperAdmin,
        avatarUrl: user.avatarUrl,
        emailVerified: user.emailVerified,
      },
    };
  }

  /**
   * Link a social identity to an already authenticated user
   */
  public async linkSocialIdentity(userId: string, profile: SocialProfile) {
    const existing = await prisma.userIdentity.findUnique({
      where: {
        provider_providerId: {
          provider: profile.provider,
          providerId: profile.providerId,
        },
      },
    });

    if (existing) {
      if (existing.userId === userId) {
        return { success: true, message: 'Identity already linked' };
      }
      throw new Error(`This ${profile.provider} account is already linked to another user`);
    }

    await prisma.userIdentity.create({
      data: {
        userId,
        provider: profile.provider,
        providerId: profile.providerId,
        email: profile.email,
        profile: profile.rawProfile as any,
      },
    });

    await prisma.auditLog.create({
      data: {
        userId,
        action: 'user.identity_linked',
        details: { provider: profile.provider, providerId: profile.providerId },
      },
    });

    return { success: true, message: `Successfully linked ${profile.provider} account` };
  }
}

export const socialAuthService = new SocialAuthService();
