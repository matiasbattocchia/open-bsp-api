'use client';

import React, { useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { ArrowLeft, Copy, Check, Download, KeyRound, Mail, ShieldCheck, RefreshCw, Pencil } from 'lucide-react';
import { apiRequest } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { OtpInput } from '@/components/OtpInput';

interface SecurityStatus {
  totpEnabled: boolean;
  emailOtpEnabled: boolean;
  totpLabel: string;
  remainingRecoveryCodes: number;
}

export default function SecuritySettingsPage() {
  const { user, loading: authLoading, refreshUser } = useAuth();
  const [status, setStatus] = useState<SecurityStatus | null>(null);
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);

  // TOTP state
  const [totpLabel, setTotpLabel] = useState('Authenticator App');
  const [totpSetup, setTotpSetup] = useState<{ secret: string; otpauthUrl: string; qrCodeDataUrl: string; label: string } | null>(null);
  const [totpCode, setTotpCode] = useState('');
  const [totpBusy, setTotpBusy] = useState(false);

  // Email OTP state
  const [emailStep, setEmailStep] = useState<'idle' | 'sent'>('idle');
  const [emailCode, setEmailCode] = useState('');
  const [emailCooldown, setEmailCooldown] = useState(0);
  const [emailBusy, setEmailBusy] = useState(false);

  // Email change state
  const [newEmail, setNewEmail] = useState('');
  const [emailChangeStep, setEmailChangeStep] = useState<'idle' | 'sent'>('idle');
  const [emailChangeCode, setEmailChangeCode] = useState('');
  const [emailChangeBusy, setEmailChangeBusy] = useState(false);

  // Recovery codes state
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [recoveryMethod, setRecoveryMethod] = useState<'password' | 'totp' | 'email'>('password');
  const [recoveryPassword, setRecoveryPassword] = useState('');
  const [recoveryOtp, setRecoveryOtp] = useState('');
  const [recoveryOtpSent, setRecoveryOtpSent] = useState(false);
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  const [copiedRecovery, setCopiedRecovery] = useState(false);

  const loadStatus = async () => {
    const res = await apiRequest<SecurityStatus>('/api/v1/auth/2fa/status');
    if (res.data) {
      setStatus(res.data);
      if (res.data.totpLabel) setTotpLabel(res.data.totpLabel);
    }
  };

  useEffect(() => {
    if (user) void loadStatus();
  }, [user]);

  useEffect(() => {
    if (emailCooldown <= 0) return;
    const t = setTimeout(() => setEmailCooldown((c) => c - 1), 1000);
    return () => clearTimeout(t);
  }, [emailCooldown]);

  if (authLoading) {
    return <div className="p-8 text-center text-sm text-[#526170]">Loading security settings…</div>;
  }

  if (!user) {
    return (
      <div className="mx-auto max-w-md p-8 text-center space-y-4">
        <p className="text-sm text-[#526170]">Please sign in to manage two-factor authentication.</p>
        <Link href="/login" className="inline-block rounded-xl bg-[#0c163e] px-4 py-2 text-sm font-semibold text-white">
          Sign in
        </Link>
      </div>
    );
  }

  const startTotpSetup = async (reconfigure = false) => {
    if (reconfigure && !window.confirm('Reconfiguring will replace your existing Authenticator secret. Continue?')) {
      return;
    }
    setTotpBusy(true);
    setNotice(null);
    const res = await apiRequest<{ secret: string; otpauthUrl: string; qrCodeDataUrl: string; label: string }>(
      '/api/v1/auth/2fa/totp/setup',
      { method: 'POST', body: JSON.stringify({ label: totpLabel }) }
    );
    setTotpBusy(false);
    if (res.error || !res.data?.qrCodeDataUrl) {
      setNotice({ text: res.error || 'Failed to start Authenticator setup.', error: true });
    } else {
      setTotpCode('');
      setTotpSetup(res.data);
    }
  };

  const renameTotp = async () => {
    setTotpBusy(true);
    setNotice(null);
    const res = await apiRequest('/api/v1/auth/2fa/totp/rename', {
      method: 'POST',
      body: JSON.stringify({ label: totpLabel }),
    });
    setTotpBusy(false);
    if (res.error) setNotice({ text: res.error, error: true });
    else {
      setNotice({ text: 'Authenticator name updated.' });
      void loadStatus();
    }
  };

  const confirmTotpEnable = async (e: FormEvent) => {
    e.preventDefault();
    setTotpBusy(true);
    setNotice(null);
    const res = await apiRequest<{ enabled: boolean; recoveryCodes?: string[] }>('/api/v1/auth/2fa/totp/enable', {
      method: 'POST',
      body: JSON.stringify({ code: totpCode }),
    });
    setTotpBusy(false);
    if (res.error) {
      setNotice({ text: res.error, error: true });
    } else {
      setTotpSetup(null);
      setTotpCode('');
      if (res.data?.recoveryCodes) setRecoveryCodes(res.data.recoveryCodes);
      setNotice({ text: 'Authenticator App (TOTP) 2FA is now enabled.' });
      void loadStatus();
    }
  };

  const disableTotp = async (e: FormEvent) => {
    e.preventDefault();
    if (!window.confirm('Disable Authenticator App (TOTP) two-factor authentication?')) return;
    setTotpBusy(true);
    setNotice(null);
    const res = await apiRequest('/api/v1/auth/2fa/totp/disable', {
      method: 'POST',
      body: JSON.stringify({ code: totpCode }),
    });
    setTotpBusy(false);
    if (res.error) {
      setNotice({ text: res.error, error: true });
    } else {
      setTotpCode('');
      setNotice({ text: 'Authenticator App (TOTP) 2FA disabled.' });
      void loadStatus();
    }
  };

  const sendEnableEmailOtp = async () => {
    setEmailBusy(true);
    setNotice(null);
    const res = await apiRequest('/api/v1/auth/2fa/email/send', { method: 'POST' });
    setEmailBusy(false);
    if (res.error) {
      setNotice({ text: res.error, error: true });
    } else {
      setEmailStep('sent');
      setEmailCooldown(60);
      setNotice({ text: `A 6-digit verification code was sent to ${user.email} (expires in 5 minutes).` });
    }
  };

  const confirmEnableEmailOtp = async (e: FormEvent) => {
    e.preventDefault();
    setEmailBusy(true);
    setNotice(null);
    const res = await apiRequest<{ enabled: boolean; recoveryCodes?: string[] }>('/api/v1/auth/2fa/email/enable', {
      method: 'POST',
      body: JSON.stringify({ code: emailCode }),
    });
    setEmailBusy(false);
    if (res.error) {
      setNotice({ text: res.error, error: true });
    } else {
      setEmailStep('idle');
      setEmailCode('');
      if (res.data?.recoveryCodes) setRecoveryCodes(res.data.recoveryCodes);
      setNotice({ text: 'Email OTP 2FA is now enabled.' });
      void loadStatus();
    }
  };

  const disableEmailOtp = async () => {
    if (!window.confirm('Disable Email OTP two-factor authentication?')) return;
    setEmailBusy(true);
    setNotice(null);
    const res = await apiRequest('/api/v1/auth/2fa/email/disable', { method: 'POST' });
    setEmailBusy(false);
    if (res.error) setNotice({ text: res.error, error: true });
    else {
      setNotice({ text: 'Email OTP 2FA disabled.' });
      void loadStatus();
    }
  };

  const startEmailChange = async (e: FormEvent) => {
    e.preventDefault();
    setEmailChangeBusy(true);
    setNotice(null);
    const res = await apiRequest('/api/v1/auth/2fa/email/change/start', {
      method: 'POST',
      body: JSON.stringify({ newEmail }),
    });
    setEmailChangeBusy(false);
    if (res.error) setNotice({ text: res.error, error: true });
    else {
      setEmailChangeStep('sent');
      setNotice({ text: `Verification code sent to ${newEmail}.` });
    }
  };

  const confirmEmailChange = async (e: FormEvent) => {
    e.preventDefault();
    setEmailChangeBusy(true);
    setNotice(null);
    const res = await apiRequest('/api/v1/auth/2fa/email/change/confirm', {
      method: 'POST',
      body: JSON.stringify({ newEmail, code: emailChangeCode }),
    });
    setEmailChangeBusy(false);
    if (res.error) setNotice({ text: res.error, error: true });
    else {
      setEmailChangeStep('idle');
      setNewEmail('');
      setEmailChangeCode('');
      setNotice({ text: 'Verification email updated successfully.' });
      await refreshUser();
    }
  };

  const sendSensitiveEmailOtp = async () => {
    setRecoveryBusy(true);
    setNotice(null);
    const res = await apiRequest('/api/v1/auth/2fa/sensitive-otp', { method: 'POST' });
    setRecoveryBusy(false);
    if (res.error) setNotice({ text: res.error, error: true });
    else {
      setRecoveryOtpSent(true);
      setNotice({ text: `A 6-digit verification code was sent to ${user.email}.` });
    }
  };

  const regenerateRecovery = async (e: FormEvent) => {
    e.preventDefault();
    if (!window.confirm('Regenerating recovery codes invalidates all previous codes. Continue?')) return;
    setRecoveryBusy(true);
    setNotice(null);
    const body =
      recoveryMethod === 'password'
        ? { password: recoveryPassword }
        : recoveryMethod === 'totp'
          ? { totpCode: recoveryOtp }
          : { emailOtpCode: recoveryOtp };

    const res = await apiRequest<{ recoveryCodes: string[] }>('/api/v1/auth/2fa/recovery-codes/regenerate', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    setRecoveryBusy(false);
    if (res.error || !res.data?.recoveryCodes) {
      setNotice({ text: res.error || 'Failed to regenerate recovery codes.', error: true });
    } else {
      setRecoveryPassword('');
      setRecoveryOtp('');
      setRecoveryOtpSent(false);
      setRecoveryCodes(res.data.recoveryCodes);
      setNotice({ text: '10 new single-use recovery codes generated. Save them now.' });
      void loadStatus();
    }
  };

  const copyRecovery = () => {
    if (!recoveryCodes) return;
    navigator.clipboard.writeText(recoveryCodes.join('\n'));
    setCopiedRecovery(true);
    setTimeout(() => setCopiedRecovery(false), 2000);
  };

  const downloadRecovery = () => {
    if (!recoveryCodes) return;
    const blob = new Blob([`LootOps Auth Recovery Codes (${user.email})\n\n${recoveryCodes.join('\n')}\n`], {
      type: 'text/plain',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'lootops-auth-recovery-codes.txt';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <main className="mx-auto max-w-4xl space-y-6 px-4 py-8">
      <header>
        <Link href="/dashboard/account" className="inline-flex items-center gap-1.5 text-sm font-medium text-[#076550] hover:underline">
          <ArrowLeft size={16} /> Back to My account
        </Link>
        <h1 className="mt-2 text-2xl font-semibold text-[#0c163e]">Security &amp; Two-Factor Authentication</h1>
        <p className="mt-1 text-sm text-[#526170]">
          Independently enable or disable Email OTP and Authenticator App (TOTP) for <strong>{user.email}</strong>.
        </p>
      </header>

      {notice && (
        <p role={notice.error ? 'alert' : 'status'} className={`rounded-xl p-3.5 text-sm ${notice.error ? 'bg-rose-50 text-rose-700 border border-rose-200' : 'bg-[#effbf6] text-[#076550] border border-[#d5f1e7]'}`}>
          {notice.text}
        </p>
      )}

      <div className="grid gap-5 md:grid-cols-2">
        {/* 1. Email Verification Card */}
        <section className="rounded-2xl border border-[#dbe5e5] bg-white p-6 space-y-4">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-3">
              <span className="grid h-10 w-10 place-items-center rounded-xl bg-[#effbf6] text-[#076550]">
                <Mail size={18} />
              </span>
              <div>
                <h2 className="font-semibold text-[#0c163e]">Email Verification (OTP)</h2>
                <p className="text-xs text-[#526170]">6-digit single-use code, expires in 5 minutes</p>
              </div>
            </div>
            <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${status?.emailOtpEnabled ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-600'}`}>
              {status?.emailOtpEnabled ? 'Enabled' : 'Disabled'}
            </span>
          </div>

          {status?.emailOtpEnabled ? (
            <div className="space-y-3">
              <p className="text-sm text-[#526170]">
                Codes are sent to <strong>{user.email}</strong> during sign-in.
              </p>
              <button type="button" disabled={emailBusy} onClick={() => void disableEmailOtp()} className="min-h-11 rounded-xl border border-rose-200 bg-rose-50 px-4 text-sm font-semibold text-rose-700 hover:bg-rose-100 disabled:opacity-60">
                {emailBusy ? 'Disabling…' : 'Disable Email OTP'}
              </button>
            </div>
          ) : emailStep === 'sent' ? (
            <form onSubmit={confirmEnableEmailOtp} className="space-y-3">
              <p className="text-xs text-[#526170]">Enter the 6-digit code sent to {user.email}:</p>
              <OtpInput value={emailCode} onChange={setEmailCode} disabled={emailBusy} />
              <div className="flex flex-wrap gap-2">
                <button disabled={emailBusy || emailCode.length !== 6} className="min-h-11 rounded-xl bg-[#0c163e] px-4 text-sm font-semibold text-white hover:bg-[#1c2c58] disabled:opacity-60">
                  {emailBusy ? 'Verifying…' : 'Verify & Enable'}
                </button>
                <button type="button" disabled={emailBusy || emailCooldown > 0} onClick={() => void sendEnableEmailOtp()} className="min-h-11 rounded-xl border border-[#dbe5e5] px-4 text-sm font-medium text-[#0c163e] hover:bg-slate-50 disabled:opacity-60">
                  {emailCooldown > 0 ? `Resend in ${emailCooldown}s` : 'Resend code'}
                </button>
              </div>
            </form>
          ) : (
            <button type="button" disabled={emailBusy} onClick={() => void sendEnableEmailOtp()} className="min-h-11 rounded-xl bg-[#0c163e] px-4 text-sm font-semibold text-white hover:bg-[#1c2c58] disabled:opacity-60">
              {emailBusy ? 'Sending code…' : 'Enable Email OTP'}
            </button>
          )}

          {/* Change verification email */}
          <div className="border-t border-[#e6eded] pt-4 space-y-2">
            <p className="text-xs font-semibold text-[#0c163e]">Change verification email</p>
            {emailChangeStep === 'idle' ? (
              <form onSubmit={startEmailChange} className="flex gap-2">
                <input
                  type="email"
                  required
                  value={newEmail}
                  onChange={(e) => setNewEmail(e.target.value)}
                  placeholder="new-email@example.com"
                  className="min-h-10 flex-1 rounded-xl border border-[#bfcdcf] bg-[#f8fbfb] px-3 text-xs"
                />
                <button disabled={emailChangeBusy} className="min-h-10 rounded-xl border border-[#dbe5e5] px-3 text-xs font-semibold text-[#0c163e] hover:bg-slate-50">
                  {emailChangeBusy ? 'Sending…' : 'Send code'}
                </button>
              </form>
            ) : (
              <form onSubmit={confirmEmailChange} className="space-y-2">
                <OtpInput value={emailChangeCode} onChange={setEmailChangeCode} disabled={emailChangeBusy} />
                <button disabled={emailChangeBusy || emailChangeCode.length !== 6} className="min-h-10 rounded-xl bg-[#076550] px-3 text-xs font-semibold text-white">
                  Confirm new email
                </button>
              </form>
            )}
          </div>
        </section>

        {/* 2. Authenticator App (TOTP) Card */}
        <section className="rounded-2xl border border-[#dbe5e5] bg-white p-6 space-y-4">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-3">
              <span className="grid h-10 w-10 place-items-center rounded-xl bg-[#effbf6] text-[#076550]">
                <KeyRound size={18} />
              </span>
              <div>
                <h2 className="font-semibold text-[#0c163e]">Authenticator App (TOTP)</h2>
                <p className="text-xs text-[#526170]">Google &amp; Microsoft Authenticator (30s, 6 digits)</p>
              </div>
            </div>
            <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${status?.totpEnabled ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-600'}`}>
              {status?.totpEnabled ? 'Enabled' : 'Disabled'}
            </span>
          </div>

          {status?.totpEnabled && !totpSetup ? (
            <div className="space-y-4">
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  maxLength={60}
                  value={totpLabel}
                  onChange={(e) => setTotpLabel(e.target.value)}
                  className="min-h-10 flex-1 rounded-xl border border-[#bfcdcf] bg-[#f8fbfb] px-3 text-xs"
                  aria-label="Authenticator configuration name"
                />
                <button type="button" disabled={totpBusy} onClick={() => void renameTotp()} className="inline-flex min-h-10 items-center gap-1 rounded-xl border border-[#dbe5e5] px-3 text-xs font-semibold text-[#0c163e] hover:bg-slate-50">
                  <Pencil size={13} /> Rename
                </button>
              </div>

              <form onSubmit={disableTotp} className="space-y-3">
                <label className="block text-xs font-medium text-[#25334a]">
                  Enter 6-digit code (or recovery code) to disable
                  <input
                    className="mt-1 block min-h-10 w-full rounded-xl border border-[#bfcdcf] bg-[#f8fbfb] px-3 text-sm"
                    type="text"
                    required
                    value={totpCode}
                    onChange={(e) => setTotpCode(e.target.value.trim())}
                    placeholder="123456"
                  />
                </label>
                <div className="flex flex-wrap gap-2">
                  <button disabled={totpBusy} className="min-h-10 rounded-xl border border-rose-200 bg-rose-50 px-4 text-xs font-semibold text-rose-700 hover:bg-rose-100 disabled:opacity-60">
                    {totpBusy ? 'Disabling…' : 'Disable Authenticator'}
                  </button>
                  <button type="button" disabled={totpBusy} onClick={() => void startTotpSetup(true)} className="min-h-10 rounded-xl border border-[#dbe5e5] px-4 text-xs font-semibold text-[#0c163e] hover:bg-slate-50">
                    Reconfigure
                  </button>
                </div>
              </form>
            </div>
          ) : totpSetup ? (
            <form onSubmit={confirmTotpEnable} className="space-y-4">
              <div className="rounded-xl border border-[#dbe5e5] bg-[#f8fbfb] p-4 text-center space-y-2">
                <img src={totpSetup.qrCodeDataUrl} alt="Authenticator QR Code" className="mx-auto h-44 w-44 rounded-lg border border-slate-200 bg-white p-1" />
                <p className="text-xs text-[#526170]">Scan with Google or Microsoft Authenticator, or enter key manually:</p>
                <code className="block break-all font-mono text-xs font-bold text-[#076550]">{totpSetup.secret}</code>
              </div>
              <p className="text-xs font-medium text-[#25334a]">Enter 6-digit code to verify &amp; activate:</p>
              <OtpInput value={totpCode} onChange={setTotpCode} disabled={totpBusy} />
              <button disabled={totpBusy || totpCode.length !== 6} className="min-h-11 w-full rounded-xl bg-[#0c163e] px-4 text-sm font-semibold text-white hover:bg-[#1c2c58] disabled:opacity-60">
                {totpBusy ? 'Verifying…' : 'Verify & Enable Authenticator'}
              </button>
            </form>
          ) : (
            <div className="space-y-3">
              <input
                type="text"
                maxLength={60}
                value={totpLabel}
                onChange={(e) => setTotpLabel(e.target.value)}
                placeholder="Authenticator label (e.g. Work Phone)"
                className="min-h-10 w-full rounded-xl border border-[#bfcdcf] bg-[#f8fbfb] px-3 text-xs"
              />
              <button type="button" disabled={totpBusy} onClick={() => void startTotpSetup(false)} className="min-h-11 rounded-xl bg-[#0c163e] px-4 text-sm font-semibold text-white hover:bg-[#1c2c58] disabled:opacity-60">
                {totpBusy ? 'Generating QR…' : 'Enable Authenticator App'}
              </button>
            </div>
          )}
        </section>
      </div>

      {/* 3. Recovery Codes Card */}
      <section className="rounded-2xl border border-[#dbe5e5] bg-white p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <span className="grid h-10 w-10 place-items-center rounded-xl bg-[#effbf6] text-[#076550]">
              <ShieldCheck size={18} />
            </span>
            <div>
              <h2 className="font-semibold text-[#0c163e]">Backup Recovery Codes (10 Single-Use)</h2>
              <p className="text-xs text-[#526170]">
                Remaining unused codes: <strong>{status?.remainingRecoveryCodes ?? 0}</strong>
              </p>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            onClick={() => { setRecoveryMethod('password'); setRecoveryOtp(''); }}
            className={`rounded-lg px-2.5 py-1 text-xs font-semibold ${recoveryMethod === 'password' ? 'bg-[#0c163e] text-white' : 'border border-[#dbe5e5] bg-[#f8fbfb] text-[#526170]'}`}
          >
            Password
          </button>
          {status?.totpEnabled && (
            <button
              type="button"
              onClick={() => { setRecoveryMethod('totp'); setRecoveryOtp(''); }}
              className={`rounded-lg px-2.5 py-1 text-xs font-semibold ${recoveryMethod === 'totp' ? 'bg-[#0c163e] text-white' : 'border border-[#dbe5e5] bg-[#f8fbfb] text-[#526170]'}`}
            >
              Authenticator Code
            </button>
          )}
          <button
            type="button"
            onClick={() => { setRecoveryMethod('email'); setRecoveryOtp(''); }}
            className={`rounded-lg px-2.5 py-1 text-xs font-semibold ${recoveryMethod === 'email' ? 'bg-[#0c163e] text-white' : 'border border-[#dbe5e5] bg-[#f8fbfb] text-[#526170]'}`}
          >
            Email OTP
          </button>
        </div>

        <form onSubmit={regenerateRecovery} className="flex flex-wrap items-center gap-2">
          {recoveryMethod === 'password' ? (
            <input
              type="password"
              required
              value={recoveryPassword}
              onChange={(e) => setRecoveryPassword(e.target.value)}
              placeholder="Confirm current password to regenerate"
              className="min-h-10 flex-1 rounded-xl border border-[#bfcdcf] bg-[#f8fbfb] px-3 text-xs"
            />
          ) : (
            <>
              <input
                type="text"
                inputMode="numeric"
                required
                maxLength={6}
                value={recoveryOtp}
                onChange={(e) => setRecoveryOtp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder={recoveryMethod === 'totp' ? '6-digit Authenticator code' : '6-digit Email OTP code'}
                className="min-h-10 flex-1 rounded-xl border border-[#bfcdcf] bg-[#f8fbfb] px-3 text-xs tracking-widest"
              />
              {recoveryMethod === 'email' && (
                <button
                  type="button"
                  disabled={recoveryBusy}
                  onClick={() => void sendSensitiveEmailOtp()}
                  className="min-h-10 rounded-xl border border-[#dbe5e5] px-3 text-xs font-semibold text-[#0c163e] hover:bg-slate-50"
                >
                  {recoveryOtpSent ? 'Resend Email OTP' : 'Send Email OTP'}
                </button>
              )}
            </>
          )}
          <button
            type="submit"
            disabled={recoveryBusy}
            className="inline-flex min-h-10 items-center gap-2 rounded-xl border border-[#dbe5e5] bg-[#f8fbfb] px-4 text-xs font-semibold text-[#0c163e] hover:bg-[#eef4f4] disabled:opacity-60"
          >
            <RefreshCw size={14} />
            {recoveryBusy ? 'Generating…' : 'Regenerate 10 recovery codes'}
          </button>
        </form>

        {recoveryCodes && (
          <div className="rounded-xl border border-[#d5f1e7] bg-[#effbf6] p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs font-semibold text-[#076550]">Save these 10 codes now - they are only shown once:</p>
              <div className="flex items-center gap-3">
                <button type="button" onClick={copyRecovery} className="inline-flex items-center gap-1 text-xs font-semibold text-[#076550] hover:underline">
                  {copiedRecovery ? <Check size={14} /> : <Copy size={14} />}
                  {copiedRecovery ? 'Copied' : 'Copy'}
                </button>
                <button type="button" onClick={downloadRecovery} className="inline-flex items-center gap-1 text-xs font-semibold text-[#076550] hover:underline">
                  <Download size={14} />
                  Download
                </button>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
              {recoveryCodes.map((c) => (
                <code key={c} className="rounded-lg border border-[#d5f1e7] bg-white px-2.5 py-1.5 text-center font-mono text-xs font-bold text-[#0c163e]">
                  {c}
                </code>
              ))}
            </div>
          </div>
        )}
      </section>
    </main>
  );
}
