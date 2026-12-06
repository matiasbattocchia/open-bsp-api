'use client';

import React, { createContext, useContext, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { apiRequest, STORAGE_AUTH_URL } from './api';

export interface User {
  id: string;
  email: string;
  name: string | null;
  first_name?: string | null;
  last_name?: string | null;
  avatarUrl: string | null;
  isSuperAdmin: boolean;
  status: string;
  emailVerified: string | null;
  permissions?: string[];
}

interface AuthContextType {
  user: User | null;
  loading: boolean;
  login: (
    email: string,
    password: string,
    clientId?: string,
    totpCode?: string
  ) => Promise<{
    success: boolean;
    error?: string;
    requires2FA?: boolean;
    challengeToken?: string;
    methods?: { totp: boolean; email: boolean; recovery?: boolean };
    emailSent?: boolean;
  }>;
  verify2FAChallenge: (
    challengeToken: string,
    code: string,
    method?: 'totp' | 'email' | 'recovery'
  ) => Promise<{ success: boolean; error?: string }>;
  logout: () => Promise<void>;
  refreshUser: () => Promise<void>;
  hasPermission: (permission: string) => boolean;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

function mapStorageProfile(raw: any, fallbackUid?: string): User {
  const p = raw?.profile ?? raw ?? {};
  const role = String(p.role ?? '').toLowerCase();
  const isAdmin = role === 'admin' || role === 'super_admin' || role === 'superadmin';
  return {
    id: p.uid ?? fallbackUid ?? '',
    email: p.email ?? '',
    name: p.name ?? null,
    avatarUrl: p.avatar ?? null,
    isSuperAdmin: isAdmin,
    status: 'ACTIVE',
    emailVerified: p.createdAt ?? null,
    permissions: isAdmin ? ['*'] : [],
  };
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const router = useRouter();

  const refreshUser = async () => {
    try {
      const res = await apiRequest<{ user?: User }>('/api/v1/auth/me');
      if (res.data?.user) {
        setUser(res.data.user);
        return;
      }

      const token = typeof window !== 'undefined' ? window.localStorage.getItem('token') : null;
      if (!token) {
        setUser(null);
        return;
      }

      const storageRes = await apiRequest<any>(`${STORAGE_AUTH_URL}/auth/me`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (storageRes.data && (storageRes.data.profile || storageRes.data.uid || storageRes.data.email)) {
        setUser(mapStorageProfile(storageRes.data));
      } else {
        window.localStorage.removeItem('token');
        setUser(null);
      }
    } catch {
      setUser(null);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    refreshUser();
  }, []);

  const login = async (email: string, password: string, clientId?: string, totpCode?: string) => {
    const res = await apiRequest<{
      user?: User;
      sessionToken?: string;
      requires2FA?: boolean;
      challengeToken?: string;
      methods?: { totp: boolean; email: boolean; recovery?: boolean };
      emailSent?: boolean;
      error?: string;
      message?: string;
    }>('/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        email,
        password,
        ...(clientId ? { clientId } : {}),
        ...(totpCode ? { twoFactorCode: totpCode } : {}),
      }),
    });

    if (!res.error && res.data?.user) {
      setUser(res.data.user);
      return { success: true };
    }

    if (res.data?.requires2FA) {
      return {
        success: false,
        requires2FA: true,
        challengeToken: res.data.challengeToken,
        methods: res.data.methods,
        emailSent: res.data.emailSent,
        error: res.error || 'Enter your 6-digit verification code or recovery code.',
      };
    }

    const storageRes = await apiRequest<{
      success?: boolean;
      token?: string;
      uid?: string;
      profile?: any;
      requires2FA?: boolean;
      error?: string;
      message?: string;
    }>(`${STORAGE_AUTH_URL}/auth/login`, {
      method: 'POST',
      body: JSON.stringify({ email, password, ...(totpCode ? { totpCode } : {}) }),
    });

    if (!storageRes.error && storageRes.data?.token) {
      window.localStorage.setItem('token', storageRes.data.token);
      setUser(mapStorageProfile(storageRes.data.profile ?? storageRes.data, storageRes.data.uid));
      return { success: true };
    }

    if (storageRes.data?.requires2FA) {
      return { success: false, requires2FA: true, error: storageRes.error || 'Enter your 6-digit authenticator code.' };
    }

    return {
      success: false,
      error: res.error || storageRes.error || res.data?.message || storageRes.data?.message || 'Login failed',
    };
  };

  const verify2FAChallenge = async (
    challengeToken: string,
    code: string,
    method?: 'totp' | 'email' | 'recovery'
  ) => {
    const res = await apiRequest<{ user?: User; error?: string }>('/api/v1/auth/2fa/challenge/verify', {
      method: 'POST',
      body: JSON.stringify({ challengeToken, code, ...(method ? { method } : {}) }),
    });
    if (!res.error && res.data?.user) {
      setUser(res.data.user);
      return { success: true };
    }
    return { success: false, error: res.error || 'Invalid verification code' };
  };

  const logout = async () => {
    await apiRequest('/api/v1/auth/logout', { method: 'POST' }).catch(() => {});
    if (typeof window !== 'undefined') {
      window.localStorage.removeItem('token');
    }
    setUser(null);
    router.push('/login');
  };

  const hasPermission = (permission: string) => {
    if (!user) return false;
    if (user.isSuperAdmin) return true;
    return Boolean(user.permissions && (user.permissions.includes('*') || user.permissions.includes(permission)));
  };

  return (
    <AuthContext.Provider value={{ user, loading, login, verify2FAChallenge, logout, refreshUser, hasPermission }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
