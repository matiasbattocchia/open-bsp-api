import * as jose from 'jose';

export interface AuthClientConfig {
  issuer: string;
  clientId: string;
  redirectUri: string;
  postLogoutRedirectUri?: string;
  scopes?: string[];
  storage?: Storage;
}

export interface UserProfile {
  sub: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  picture?: string;
  roles?: string[];
  permissions?: string[];
  is_super_admin?: boolean;
  [key: string]: any;
}

export interface TokenResponse {
  access_token: string;
  id_token: string;
  refresh_token?: string;
  token_type: string;
  expires_in: number;
  scope?: string;
}

export interface TwoFactorMethods {
  totp: boolean;
  email: boolean;
  recovery?: boolean;
}

export interface PasswordLoginResult {
  requires2FA: boolean;
  challengeToken?: string;
  methods?: TwoFactorMethods;
  emailSent?: boolean;
  token?: string;
  uid?: string;
  profile?: UserProfile;
}

export class AuthClient {
  public readonly issuer: string;
  public readonly clientId: string;
  public readonly redirectUri: string;
  public readonly postLogoutRedirectUri: string;
  public readonly scopes: string[];
  private storage: Storage | null = null;
  private memoryStore = new Map<string, string>();
  private jwks: jose.JWTVerifyGetKey | null = null;
  private readonly endpointBase: string;

  constructor(config: AuthClientConfig) {
    this.issuer = config.issuer.replace(/\/+$/, '');
    this.endpointBase = this.issuer.endsWith('/oidc') ? this.issuer : `${this.issuer}/oidc`;
    this.clientId = config.clientId;
    this.redirectUri = config.redirectUri;
    this.postLogoutRedirectUri = config.postLogoutRedirectUri || config.redirectUri;
    this.scopes = config.scopes || ['openid', 'email', 'profile', 'offline_access'];

    if (config.storage) {
      this.storage = config.storage;
    } else if (typeof window !== 'undefined' && window.sessionStorage) {
      this.storage = window.sessionStorage;
    }
  }

  private setItem(key: string, value: string): void {
    if (this.storage) {
      this.storage.setItem(`auth_${this.clientId}_${key}`, value);
    } else {
      this.memoryStore.set(key, value);
    }
  }

  private getItem(key: string): string | null {
    if (this.storage) {
      return this.storage.getItem(`auth_${this.clientId}_${key}`);
    }
    return this.memoryStore.get(key) || null;
  }

  private removeItem(key: string): void {
    if (this.storage) {
      this.storage.removeItem(`auth_${this.clientId}_${key}`);
    } else {
      this.memoryStore.delete(key);
    }
  }

  /**
   * Generate cryptographically secure random string (URL-safe)
   */
  public generateRandomString(length = 43): string {
    const charset = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';
    const randomValues = new Uint8Array(length);
    const cryptoObj = typeof window !== 'undefined' ? window.crypto : globalThis.crypto;

    if (cryptoObj?.getRandomValues) {
      cryptoObj.getRandomValues(randomValues);
    } else {
      for (let i = 0; i < length; i++) {
        randomValues[i] = Math.floor(Math.random() * 256);
      }
    }

    return Array.from(randomValues)
      .map((b) => charset[b % charset.length])
      .join('');
  }

  /**
   * Compute PKCE S256 code_challenge using standard Web Crypto API
   */
  public async computeS256Challenge(verifier: string): Promise<string> {
    const encoder = new TextEncoder();
    const data = encoder.encode(verifier);
    const cryptoObj = typeof window !== 'undefined' ? window.crypto : globalThis.crypto;

    if (!cryptoObj?.subtle) {
      throw new Error('Web Crypto API (crypto.subtle) is not available in this environment');
    }

    const digest = await cryptoObj.subtle.digest('SHA-256', data);
    const bytes = new Uint8Array(digest);
    let binary = '';
    for (let i = 0; i < bytes.byteLength; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    const base64 = btoa(binary);
    return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  /**
   * Build login authorization URL and store PKCE code_verifier
   */
  public async createLoginUrl(): Promise<string> {
    const codeVerifier = this.generateRandomString(64);
    const state = this.generateRandomString(32);
    const nonce = this.generateRandomString(32);
    const codeChallenge = await this.computeS256Challenge(codeVerifier);

    this.setItem('pkce_verifier', codeVerifier);
    this.setItem('oauth_state', state);
    this.setItem('oauth_nonce', nonce);

    const params = new URLSearchParams({
      client_id: this.clientId,
      response_type: 'code',
      redirect_uri: this.redirectUri,
      scope: this.scopes.join(' '),
      state,
      nonce,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });

    return `${this.endpointBase}/auth?${params.toString()}`;
  }

  public async login(): Promise<void> {
    const loginUrl = await this.createLoginUrl();
    if (typeof window !== 'undefined') {
      window.location.href = loginUrl;
    }
  }

  public async handleCallback(urlParams?: URLSearchParams): Promise<{
    tokens: TokenResponse;
    user: UserProfile;
  }> {
    const params =
      urlParams ||
      (typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : new URLSearchParams());

    const error = params.get('error');
    if (error) {
      throw new Error(`Authentication Error: ${error} (${params.get('error_description') || ''})`);
    }

    const code = params.get('code');
    const returnedState = params.get('state');

    if (!code) {
      throw new Error('No authorization code received in callback URL');
    }

    const savedState = this.getItem('oauth_state');
    const codeVerifier = this.getItem('pkce_verifier');

    if (savedState && returnedState !== savedState) {
      throw new Error('OAuth state mismatch: possible CSRF attack');
    }

    if (!codeVerifier) {
      throw new Error('PKCE code_verifier missing from storage');
    }

    const tokenUrl = `${this.endpointBase}/token`;
    const tokenRes = await fetch(tokenUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: this.clientId,
        code,
        redirect_uri: this.redirectUri,
        code_verifier: codeVerifier,
      }),
    });

    if (!tokenRes.ok) {
      const errText = await tokenRes.text();
      throw new Error(`Token exchange failed (${tokenRes.status}): ${errText}`);
    }

    const tokens: TokenResponse = await tokenRes.json();
    const user = await this.verifyIdToken(tokens.id_token);

    this.setItem('access_token', tokens.access_token);
    this.setItem('id_token', tokens.id_token);
    if (tokens.refresh_token) {
      this.setItem('refresh_token', tokens.refresh_token);
    }
    this.setItem('user_profile', JSON.stringify(user));

    this.removeItem('pkce_verifier');
    this.removeItem('oauth_state');
    this.removeItem('oauth_nonce');

    return { tokens, user };
  }

  public async verifyIdToken(idToken: string): Promise<UserProfile> {
    if (!this.jwks) {
      const jwksUrl = new URL(`${this.endpointBase}/jwks`);
      this.jwks = jose.createRemoteJWKSet(jwksUrl);
    }

    const { payload } = await jose.jwtVerify(idToken, this.jwks, {
      issuer: this.issuer,
      audience: this.clientId,
    });

    return payload as UserProfile;
  }

  public getCurrentUser(): UserProfile | null {
    const raw = this.getItem('user_profile');
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  public hasPermission(permission: string): boolean {
    const user = this.getCurrentUser();
    if (!user) return false;
    if (user.is_super_admin) return true;
    return Boolean(user.permissions && user.permissions.includes(permission));
  }

  public hasRole(role: string): boolean {
    const user = this.getCurrentUser();
    if (!user) return false;
    if (user.is_super_admin && role === 'super_admin') return true;
    return Boolean(user.roles && user.roles.includes(role));
  }

  public async refreshTokens(): Promise<TokenResponse> {
    const refreshToken = this.getItem('refresh_token');
    if (!refreshToken) {
      throw new Error('No refresh token available');
    }

    const tokenRes = await fetch(`${this.endpointBase}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: this.clientId,
        refresh_token: refreshToken,
      }),
    });

    if (!tokenRes.ok) {
      this.clearSession();
      throw new Error('Failed to refresh tokens');
    }

    const tokens: TokenResponse = await tokenRes.json();
    this.setItem('access_token', tokens.access_token);
    if (tokens.id_token) {
      this.setItem('id_token', tokens.id_token);
      const user = await this.verifyIdToken(tokens.id_token);
      this.setItem('user_profile', JSON.stringify(user));
    }
    if (tokens.refresh_token) {
      this.setItem('refresh_token', tokens.refresh_token);
    }

    return tokens;
  }

  public clearSession(): void {
    this.removeItem('access_token');
    this.removeItem('id_token');
    this.removeItem('refresh_token');
    this.removeItem('user_profile');
    this.removeItem('pkce_verifier');
    this.removeItem('oauth_state');
    this.removeItem('oauth_nonce');
  }

  public logout(): void {
    const idToken = this.getItem('id_token');
    this.clearSession();

    const params = new URLSearchParams({
      client_id: this.clientId,
      post_logout_redirect_uri: this.postLogoutRedirectUri,
    });

    if (idToken) {
      params.append('id_token_hint', idToken);
    }

    if (typeof window !== 'undefined') {
      window.location.href = `${this.endpointBase}/session/end?${params.toString()}`;
    }
  }

  private get authApiBase(): string {
    return this.issuer.replace(/\/oidc\/?$/, '');
  }

  /**
   * Direct email/password login with automatic 2FA challenge detection
   */
  public async loginWithPassword(email: string, password: string): Promise<PasswordLoginResult> {
    const res = await fetch(`${this.authApiBase}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, clientId: this.clientId }),
    });
    const data = await res.json().catch(() => ({}));

    if (res.status === 403 && data.requires2FA) {
      return {
        requires2FA: true,
        challengeToken: data.challengeToken,
        methods: data.methods,
        emailSent: Boolean(data.emailSent),
      };
    }

    if (!res.ok) {
      throw new Error(data.error || 'Authentication failed');
    }

    if (data.token) {
      this.setItem('access_token', data.token);
    }
    if (data.profile) {
      this.setItem('user_profile', JSON.stringify(data.profile));
    }

    return {
      requires2FA: false,
      token: data.token,
      uid: data.uid,
      profile: data.profile,
    };
  }

  /**
   * Verify a 2FA challenge using Email OTP, Authenticator App (TOTP), or a Recovery Code
   */
  public async verifyTwoFactorChallenge(
    challengeToken: string,
    code: string,
    method?: 'totp' | 'email' | 'recovery'
  ): Promise<PasswordLoginResult> {
    const res = await fetch(`${this.authApiBase}/auth/2fa/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeToken, code, ...(method ? { method } : {}) }),
    });
    const data = await res.json().catch(() => ({}));

    if (!res.ok) {
      throw new Error(data.error || '2FA verification failed');
    }

    if (data.token) {
      this.setItem('access_token', data.token);
    }
    if (data.profile) {
      this.setItem('user_profile', JSON.stringify(data.profile));
    }

    return {
      requires2FA: false,
      token: data.token,
      uid: data.uid,
      profile: data.profile,
    };
  }

  /**
   * Resend the 6-digit Email OTP for an active 2FA login challenge
   */
  public async resendTwoFactorEmailOtp(challengeToken: string): Promise<{ sent: boolean; expiresInSeconds: number; resendCooldownSeconds: number }> {
    const res = await fetch(`${this.authApiBase}/auth/2fa/resend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeToken }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || 'Could not resend 2FA code');
    }
    return data;
  }
}
