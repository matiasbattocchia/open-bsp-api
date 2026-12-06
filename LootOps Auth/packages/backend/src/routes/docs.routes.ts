import { Router, type Request, type Response } from 'express';
import swaggerUi from 'swagger-ui-express';
import { isOidcEnabled } from '../oidc/runtime.js';

export const docsRouter = Router();

function buildSwaggerDocument() {
  const oidcNote = isOidcEnabled()
    ? 'OAuth 2.0 / OIDC Authorization Code Flow with PKCE without client secrets, '
    : '';
  return {
    openapi: '3.0.3',
    info: {
      title: 'LootOps Auth API',
      version: '1.0.0',
      description: `Production-ready, multi-tenant authentication and authorization server. Supports ${oidcNote}invite-only registrations, RBAC, and session management.`,
    },
  servers: [
    {
      url: '/api/v1',
      description: 'API v1 root',
    },
  ],
  components: {
    securitySchemes: {
      cookieAuth: {
        type: 'apiKey',
        in: 'cookie',
        name: 'auth_session',
      },
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
      },
    },
  },
  paths: {
    '/auth/login': {
      post: {
        summary: 'Authenticate with email and password',
        tags: ['Authentication'],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string' },
                  totpCode: { type: 'string', description: 'Optional 6-digit 2FA authenticator code' },
                  clientId: { type: 'string', description: 'Optional application client ID' },
                },
                required: ['email', 'password'],
              },
            },
          },
        },
        responses: {
          200: { description: 'Authenticated successfully' },
          401: { description: 'Invalid email or password' },
          403: { description: 'Suspended or unauthorized for application' },
        },
      },
    },
    '/auth/logout': {
      post: {
        summary: 'Sign out and revoke session',
        tags: ['Authentication'],
        security: [{ cookieAuth: [] }, { bearerAuth: [] }],
        responses: { 200: { description: 'Logged out successfully' } },
      },
    },
    '/auth/me': {
      get: {
        summary: 'Get current authenticated user and permissions',
        tags: ['Authentication'],
        security: [{ cookieAuth: [] }, { bearerAuth: [] }],
        responses: { 200: { description: 'Current user profile' } },
      },
    },
    '/auth/2fa/status': {
      get: {
        summary: 'Get current user 2FA status',
        tags: ['Two-Factor Auth'],
        security: [{ cookieAuth: [] }, { bearerAuth: [] }],
        responses: { 200: { description: '{ enabled: boolean }' } },
      },
    },
    '/auth/2fa/setup': {
      post: {
        summary: 'Generate a new TOTP 2FA secret and otpauth URI',
        tags: ['Two-Factor Auth'],
        security: [{ cookieAuth: [] }, { bearerAuth: [] }],
        responses: { 200: { description: '{ secret, otpauthUrl }' } },
      },
    },
    '/auth/2fa/enable': {
      post: {
        summary: 'Verify a 6-digit TOTP code and enable 2FA',
        tags: ['Two-Factor Auth'],
        security: [{ cookieAuth: [] }, { bearerAuth: [] }],
        responses: { 200: { description: '{ success: true, enabled: true }' } },
      },
    },
    '/auth/2fa/disable': {
      post: {
        summary: 'Verify a 6-digit TOTP code and disable 2FA',
        tags: ['Two-Factor Auth'],
        security: [{ cookieAuth: [] }, { bearerAuth: [] }],
        responses: { 200: { description: '{ success: true, enabled: false }' } },
      },
    },
    '/invitations': {
      get: {
        summary: 'List invitations',
        tags: ['Invitations'],
        security: [{ cookieAuth: [] }, { bearerAuth: [] }],
        responses: { 200: { description: 'List of invitations' } },
      },
      post: {
        summary: 'Create and send invitation',
        tags: ['Invitations'],
        security: [{ cookieAuth: [] }, { bearerAuth: [] }],
        responses: { 201: { description: 'Invitation created and dispatched' } },
      },
    },
    '/applications': {
      get: {
        summary: 'List registered client applications',
        tags: ['Applications'],
        security: [{ cookieAuth: [] }, { bearerAuth: [] }],
        responses: { 200: { description: 'List of applications' } },
      },
      post: {
        summary: 'Register new application',
        tags: ['Applications'],
        security: [{ cookieAuth: [] }, { bearerAuth: [] }],
        responses: { 201: { description: 'Application registered' } },
      },
    },
    '/roles': {
      get: {
        summary: 'List roles and permissions',
        tags: ['Roles & Permissions'],
        security: [{ cookieAuth: [] }, { bearerAuth: [] }],
        responses: { 200: { description: 'List of roles' } },
      },
    },
    },
  };
}

docsRouter.use('/', swaggerUi.serve);
docsRouter.get('/', (req: Request, res: Response, next) => {
  swaggerUi.setup(buildSwaggerDocument())(req, res, next);
});
