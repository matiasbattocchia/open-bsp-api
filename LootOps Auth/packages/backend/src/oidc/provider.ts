import Provider, { type Configuration, type Account, type KoaContextWithOIDC } from 'oidc-provider';
import { prisma } from '../prisma/client.js';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { getOrGenerateKeystore } from './keystore.js';
import { OidcPrismaAdapter } from './adapter.js';
import { rbacService } from '../services/rbac.service.js';

export async function createOidcProvider(): Promise<Provider> {
  const keystore = await getOrGenerateKeystore();

  const oidcConfig: Configuration = {
    adapter: OidcPrismaAdapter,
    jwks: keystore as any,

    // Account finder
    async findAccount(ctx: KoaContextWithOIDC, id: string): Promise<Account | undefined> {
      try {
        const user = await prisma.user.findUnique({
          where: { id },
          include: {
            memberships: { include: { application: true } },
            roles: { include: { role: true } },
          },
        });

        if (!user || user.status !== 'ACTIVE') return undefined;

        const clientId = (ctx as any)?.oidc?.client?.clientId ?? (ctx as any)?.oidc?.params?.client_id;
        const activeApps = user.memberships
          .filter((m) => m.status === 'ACTIVE' && m.application.status === 'ACTIVE')
          .map((m) => m.application.clientId);
        const allowedInApp = user.isSuperAdmin || (typeof clientId === 'string' && activeApps.includes(clientId));

        return {
          accountId: user.id,
          async claims(use, scope) {
            const permissions = await rbacService.getUserPermissions(user.id);
            const userRoles = user.roles.map((r) => r.role.slug);

            return {
              sub: user.id,
              email: user.email,
              email_verified: Boolean(user.emailVerified),
              name: user.name || undefined,
              picture: user.avatarUrl || undefined,
              updated_at: Math.floor(user.updatedAt.getTime() / 1000),
              status: user.status,
              created_at: user.createdAt.toISOString(),
              allowed_in_app: allowedInApp,
              allowed_apps: activeApps,
              roles: userRoles,
              permissions: Array.from(permissions),
              is_super_admin: user.isSuperAdmin,
            };
          },
        };
      } catch (err) {
        logger.error({ err, accountId: id }, 'Error finding account for OIDC claims');
        return undefined;
      }
    },

    // Dynamic client configuration loading from database
    clients: [
      // Fallback default client if database is initializing
      {
        client_id: 'my-website',
        client_name: 'Default Demo Application',
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        redirect_uris: ['http://localhost:3001/auth/callback', 'https://mywebsite.com/auth/callback'],
        post_logout_redirect_uris: [
          'http://localhost:3001',
          'http://localhost:3001/',
          'https://mywebsite.com',
          'https://mywebsite.com/',
        ],
        scope: 'openid email profile offline_access',
      },
    ],

    // Client registration & lookup
    extraClientMetadata: {
      properties: [],
    },

    // Scopes supported
    scopes: ['openid', 'email', 'profile', 'offline_access', 'roles'],

    // Claims supported (also include core user info in openid & ID tokens)
    conformIdTokenClaims: false,
    claims: {
      openid: ['sub', 'email', 'email_verified', 'name', 'picture', 'allowed_in_app', 'allowed_apps'],
      email: ['email', 'email_verified'],
      profile: ['name', 'picture', 'updated_at', 'status', 'created_at', 'allowed_in_app', 'allowed_apps'],
      roles: ['roles', 'permissions', 'is_super_admin', 'allowed_in_app', 'allowed_apps'],
    },

    // PKCE Configuration: S256 enforced for public clients
    pkce: {
      methods: ['S256'],
      required: (ctx, client) => {
        // Enforce PKCE on all public clients without client secret
        return client.tokenEndpointAuthMethod === 'none';
      },
    },

    // Features
    features: {
      devInteractions: { enabled: false }, // Use custom login UI
      revocation: { enabled: true },
      userinfo: { enabled: true },
      rpInitiatedLogout: {
        enabled: true,
        logoutSource(ctx: any, form: any) {
          ctx.body = `<!DOCTYPE html>
          <html>
            <head><title>Logged Out</title></head>
            <body style="font-family: sans-serif; text-align: center; padding-top: 50px;">
              <h2>You have been securely signed out</h2>
              ${form}
              <script>document.forms[0].submit();</script>
            </body>
          </html>`;
        },
      },
      clientCredentials: { enabled: true },
    },

    // Refresh token rotation & replay detection
    issueRefreshToken(ctx: any, client: any, code: any) {
      return (
        client.grantTypes.includes('refresh_token') &&
        (code.scopes.has('offline_access') || (ctx.oidc.params?.scope?.includes('offline_access') ?? false))
      );
    },

    // TTL Settings (seconds)
    ttl: {
      AccessToken: (ctx: any, token: any, client: any) => 3600, // 1 hour
      AuthorizationCode: 600, // 10 minutes
      IdToken: 3600,
      RefreshToken: (ctx: any, token: any, client: any) => 30 * 24 * 3600, // 30 days
      Interaction: 3600,
      Session: 30 * 24 * 3600,
    },

    // Custom interaction URL routing
    interactions: {
      url(ctx: any, interaction: any) {
        return `/auth/interaction/${interaction.uid}`;
      },
    },

    // Cookies
    cookies: {
      keys: [config.SESSION_SECRET],
      short: {
        secure: config.COOKIE_SECURE,
        sameSite: 'lax',
      },
      long: {
        secure: config.COOKIE_SECURE,
        sameSite: 'lax',
      },
    },
  };

  const oidc = new Provider(config.ISSUER_URL, oidcConfig);

  (oidc as any).on('server_error', (ctx: any, err: unknown) => {
    logger.error({ err, path: ctx?.path }, 'OIDC provider server error');
  });

  // Set proxy headers trust
  oidc.proxy = true;

  return oidc;
}
