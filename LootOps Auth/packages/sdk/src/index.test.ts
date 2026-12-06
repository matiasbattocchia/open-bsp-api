import { describe, it, expect } from 'vitest';
import { AuthClient } from './index.js';

describe('AuthClient SDK', () => {
  it('initializes with configuration', () => {
    const auth = new AuthClient({
      issuer: 'https://auth.example.com/',
      clientId: 'my-website',
      redirectUri: 'https://mywebsite.com/auth/callback',
    });

    expect(auth.issuer).toBe('https://auth.example.com');
    expect(auth.clientId).toBe('my-website');
    expect(auth.redirectUri).toBe('https://mywebsite.com/auth/callback');
  });

  it('generates random strings for PKCE verifier and state', () => {
    const auth = new AuthClient({
      issuer: 'https://auth.example.com',
      clientId: 'my-website',
      redirectUri: 'https://mywebsite.com/auth/callback',
    });

    const rand1 = auth.generateRandomString(43);
    const rand2 = auth.generateRandomString(43);
    expect(rand1).toHaveLength(43);
    expect(rand1).not.toBe(rand2);
  });

  it('uses the public issuer path without duplicating the OIDC prefix', async () => {
    const auth = new AuthClient({
      issuer: 'http://localhost:3000/oidc',
      clientId: 'my-website',
      redirectUri: 'http://localhost:3001/auth/callback',
    });

    const url = new URL(await auth.createLoginUrl());
    expect(url.origin).toBe('http://localhost:3000');
    expect(url.pathname).toBe('/oidc/auth');
  });

  it('computes S256 code_challenge correctly', async () => {
    const auth = new AuthClient({
      issuer: 'https://auth.example.com',
      clientId: 'my-website',
      redirectUri: 'https://mywebsite.com/auth/callback',
    });

    const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    const challenge = await auth.computeS256Challenge(verifier);
    expect(challenge).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });

  it('creates standards-compliant PKCE authorization URL without client secrets', async () => {
    const auth = new AuthClient({
      issuer: 'https://auth.example.com',
      clientId: 'my-website',
      redirectUri: 'https://mywebsite.com/auth/callback',
      scopes: ['openid', 'email', 'profile'],
    });

    const loginUrl = await auth.createLoginUrl();
    const url = new URL(loginUrl);

    expect(url.origin).toBe('https://auth.example.com');
    expect(url.pathname).toBe('/oidc/auth');
    expect(url.searchParams.get('client_id')).toBe('my-website');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toBeTruthy();
    expect(url.searchParams.get('state')).toBeTruthy();
    expect(url.searchParams.get('nonce')).toBeTruthy();
    // Verify no client secret is included in URL!
    expect(url.searchParams.get('client_secret')).toBeNull();
  });
});
