'use client';

import React, { Suspense, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useAuth } from '@/lib/auth-context';
import { apiRequest } from '@/lib/api';
import { Mail, Lock, AlertCircle, ArrowRight, Eye, EyeOff, Github } from 'lucide-react';
import { OtpInput } from '@/components/OtpInput';
import Image from 'next/image';
import Link from 'next/link';

function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const interaction = searchParams.get('interaction');
  const returnTo = searchParams.get('return_to');
  const authorizationPath = returnTo?.startsWith('/oauth/authorize?') ? returnTo : null;
  const errorParam = searchParams.get('error');

  const { user, login, verify2FAChallenge } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [requires2FA, setRequires2FA] = useState(false);
  const [challengeToken, setChallengeToken] = useState<string | null>(null);
  const [availableMethods, setAvailableMethods] = useState<{ totp: boolean; email: boolean }>({ totp: false, email: false });
  const [selectedMethod, setSelectedMethod] = useState<'totp' | 'email' | 'recovery'>('totp');
  const [resendCooldown, setResendCooldown] = useState(0);
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState(errorParam || '');
  const [loading, setLoading] = useState(false);
  const [providers, setProviders] = useState<{ google: boolean; github: boolean }>({
    google: false,
    github: false,
  });

  useEffect(() => {
    if (user && !interaction) {
      if (authorizationPath) window.location.assign(authorizationPath);
      else router.push('/dashboard');
    }
  }, [user, interaction, authorizationPath, router]);

  useEffect(() => {
    // Fetch active social providers configured on the server
    apiRequest<{ providers: { google: boolean; github: boolean } }>('/api/v1/auth/providers')
      .then((res) => {
        if (res.data?.providers) {
          setProviders(res.data.providers);
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = setTimeout(() => setResendCooldown((c) => c - 1), 1000);
    return () => clearTimeout(timer);
  }, [resendCooldown]);

  const handleResendEmailOtp = async () => {
    if (!challengeToken || resendCooldown > 0) return;
    setError('');
    const res = await apiRequest('/api/v1/auth/2fa/challenge/resend', {
      method: 'POST',
      body: JSON.stringify({ challengeToken }),
    });
    if (res.error) {
      setError(res.error);
    } else {
      setResendCooldown(60);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);

    try {
      const res =
        requires2FA && challengeToken
          ? await verify2FAChallenge(challengeToken, totpCode, selectedMethod)
          : await login(email, password, undefined, requires2FA ? totpCode : undefined);

      if (!res.success) {
        if ('requires2FA' in res && res.requires2FA) {
          setRequires2FA(true);
          if ('challengeToken' in res && typeof res.challengeToken === 'string') setChallengeToken(res.challengeToken);
          const methods = (('methods' in res && res.methods) ? res.methods : { totp: true, email: false }) as {
            totp?: boolean;
            email?: boolean;
          };
          setAvailableMethods({ totp: Boolean(methods.totp), email: Boolean(methods.email) });
          setSelectedMethod(methods.totp ? 'totp' : methods.email ? 'email' : 'recovery');
          if ('emailSent' in res && res.emailSent) setResendCooldown(60);
          setTotpCode('');
        }
        setError(res.error || 'Invalid credentials');
        setLoading(false);
        return;
      }

      if (interaction) {
        const finishRes = await apiRequest<{ redirectTo?: string }>(`/auth/interaction/${interaction}/finish`, {
          method: 'POST',
        });
        if (finishRes.error) {
          setError(finishRes.error || 'Could not finish signing in');
          setLoading(false);
          return;
        }
        if (finishRes.data?.redirectTo) {
          window.location.href = finishRes.data.redirectTo;
          return;
        }
      }

      if (!authorizationPath) router.push('/dashboard');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'An error occurred during sign in');
      setLoading(false);
    }
  };

  const hasAnySocialProvider = providers.google || providers.github;

  return (
    <section aria-labelledby="sign-in-title" className="login-panel w-full max-w-[28rem] rounded-[1.5rem] border border-[#dbe5e5] bg-white p-6 sm:p-9">
      <header className="mb-8 flex flex-col items-center text-center">
        <div className="mb-5 grid h-16 w-16 place-items-center rounded-2xl border border-[#d5f1e7] bg-[#effbf6]">
          <Image src="/icon.svg" alt="" width={36} height={36} priority />
        </div>
        <h1 id="sign-in-title" className="text-[2rem] font-semibold leading-tight tracking-tight text-[#0c163e]">Sign in</h1>
        <p className="mt-2 text-sm text-[#526170]">Access your LootOps Auth account.</p>
      </header>

      {error && (
        <div role="alert" className="mb-5 flex items-start gap-2.5 p-3.5 text-sm rounded-lg bg-red-50 border border-red-200 text-red-700">
          <AlertCircle className="h-5 w-5 flex-shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      <form onSubmit={handleSubmit} className="space-y-5" aria-busy={loading}>
        <div>
          <label htmlFor="email" className="mb-2 block text-sm font-semibold text-[#25334a]">
            Email address
          </label>
          <div className="relative">
            <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none text-slate-400">
              <Mail className="h-4 w-4" aria-hidden="true" />
            </div>
            <input
              id="email"
              type="email"
              autoComplete="username"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="name@example.com"
              className="login-input pl-9 pr-3.5"
            />
          </div>
        </div>

        <div>
          <div className="mb-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <label htmlFor="password" className="text-sm font-semibold text-[#25334a]">
              Password
            </label>
            <Link
              href="/forgot-password"
              className="text-sm font-medium text-[#076550] hover:underline"
            >
              Forgot password?
            </Link>
          </div>
          <div className="relative">
            <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none text-slate-400">
              <Lock className="h-4 w-4" aria-hidden="true" />
            </div>
            <input
              id="password"
              type={showPassword ? 'text' : 'password'}
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
              className="login-input pl-9 pr-12"
            />
            <button
              type="button"
              aria-label={showPassword ? 'Hide password' : 'Show password'}
              aria-controls="password"
              onClick={() => setShowPassword(!showPassword)}
              className="absolute inset-y-0 right-0 grid w-11 place-items-center rounded-r-xl text-[#526170] hover:text-[#076550] focus-visible:outline-offset-[-4px]"
            >
              {showPassword ? <EyeOff size={17} aria-hidden="true" /> : <Eye size={17} aria-hidden="true" />}
            </button>
          </div>
        </div>

        {requires2FA && (
          <div className="space-y-3 rounded-xl border border-[#dbe5e5] bg-[#f8fbfb] p-4">
            <div className="flex flex-wrap gap-1.5">
              {availableMethods.totp && (
                <button
                  type="button"
                  onClick={() => { setSelectedMethod('totp'); setTotpCode(''); }}
                  className={`rounded-lg px-2.5 py-1 text-xs font-semibold ${selectedMethod === 'totp' ? 'bg-[#0c163e] text-white' : 'bg-white text-[#526170] border border-[#dbe5e5]'}`}
                >
                  Authenticator App
                </button>
              )}
              {availableMethods.email && (
                <button
                  type="button"
                  onClick={() => { setSelectedMethod('email'); setTotpCode(''); }}
                  className={`rounded-lg px-2.5 py-1 text-xs font-semibold ${selectedMethod === 'email' ? 'bg-[#0c163e] text-white' : 'bg-white text-[#526170] border border-[#dbe5e5]'}`}
                >
                  Email OTP
                </button>
              )}
              <button
                type="button"
                onClick={() => { setSelectedMethod('recovery'); setTotpCode(''); }}
                className={`rounded-lg px-2.5 py-1 text-xs font-semibold ${selectedMethod === 'recovery' ? 'bg-[#0c163e] text-white' : 'bg-white text-[#526170] border border-[#dbe5e5]'}`}
              >
                Recovery Code
              </button>
            </div>

            {selectedMethod === 'recovery' ? (
              <input
                id="totpCode"
                type="text"
                required
                maxLength={16}
                value={totpCode}
                onChange={(e) => setTotpCode(e.target.value.toUpperCase())}
                placeholder="ABCD-1234"
                className="login-input px-3.5 tracking-widest"
              />
            ) : (
              <OtpInput
                value={totpCode}
                onChange={setTotpCode}
                disabled={loading}
                label={selectedMethod === 'email' ? '6-digit Email OTP code' : '6-digit Authenticator code'}
              />
            )}

            {selectedMethod === 'email' && challengeToken && (
              <button
                type="button"
                disabled={resendCooldown > 0}
                onClick={() => void handleResendEmailOtp()}
                className="text-xs font-medium text-[#076550] hover:underline disabled:text-[#526170] disabled:no-underline"
              >
                {resendCooldown > 0 ? `Resend code in ${resendCooldown}s` : 'Resend 6-digit email code'}
              </button>
            )}
          </div>
        )}

        <button
          type="submit"
          disabled={loading}
          className="flex min-h-12 w-full items-center justify-center gap-2.5 rounded-xl bg-[#0c163e] px-4 py-3 text-sm font-semibold text-white transition-colors hover:bg-[#1c2c58] disabled:cursor-not-allowed disabled:opacity-60"
        >
          {loading ? 'Signing in...' : 'Sign in'}
          {!loading && <ArrowRight className="h-4 w-4 text-[#60edb9]" aria-hidden="true" />}
        </button>
      </form>

      {/* Dynamic Social Login: Only displayed if at least one provider is enabled */}
      {hasAnySocialProvider && (
        <>
          <div className="relative my-6">
            <div className="absolute inset-0 flex items-center">
              <div className="w-full border-t border-slate-200"></div>
            </div>
            <div className="relative flex justify-center text-xs uppercase">
              <span className="bg-white px-3 text-slate-400">Or continue with</span>
            </div>
          </div>

          <div className={`grid gap-3 ${providers.google && providers.github ? 'grid-cols-2' : 'grid-cols-1'}`}>
            {providers.google && (
              <a
                href="/api/v1/auth/social/google"
                className="flex items-center justify-center gap-2 py-2.5 px-3 border border-slate-300 rounded-lg text-sm font-medium text-slate-700 hover:bg-slate-50 transition"
              >
                <svg className="h-4 w-4" viewBox="0 0 24 24">
                  <path
                    fill="#4285F4"
                    d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
                  />
                  <path
                    fill="#34A853"
                    d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
                  />
                  <path
                    fill="#FBBC05"
                    d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"
                  />
                  <path
                    fill="#EA4335"
                    d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"
                  />
                </svg>
                Google
              </a>
            )}

            {providers.github && (
              <a
                href="/api/v1/auth/social/github"
                className="flex items-center justify-center gap-2 py-2.5 px-3 border border-slate-300 rounded-lg text-sm font-medium text-slate-700 hover:bg-slate-50 transition"
              >
                <Github className="h-4 w-4" />
                GitHub
              </a>
            )}
          </div>
        </>
      )}

      <footer className="mt-7 border-t border-[#e6eded] pt-5 text-center">
        <p className="text-xs leading-relaxed text-[#526170]">
          Need an account? Ask your administrator for an invitation.
        </p>
      </footer>
    </section>
  );
}

export default function LoginPage() {
  return (
    <main className="login-shell flex min-h-dvh items-center justify-center px-4 py-10">
      <Suspense fallback={<div className="text-slate-500">Loading sign in...</div>}>
        <LoginForm />
      </Suspense>
    </main>
  );
}
