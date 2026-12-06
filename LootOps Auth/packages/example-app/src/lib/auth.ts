import { AuthClient } from '@my-auth/sdk';

export const auth = new AuthClient({
  issuer: process.env.NEXT_PUBLIC_AUTH_URL || 'http://localhost:3000/oidc',
  clientId: process.env.NEXT_PUBLIC_AUTH_CLIENT_ID || 'my-website',
  redirectUri: process.env.NEXT_PUBLIC_AUTH_REDIRECT_URI || 'http://localhost:3001/auth/callback',
  postLogoutRedirectUri: process.env.NEXT_PUBLIC_AUTH_POST_LOGOUT_URI || 'http://localhost:3001',
});
