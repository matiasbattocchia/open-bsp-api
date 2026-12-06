'use client';

import React, { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { ArrowUpRight, Bell, Download, Gauge, KeyRound, Layers, Mail, Save, Send, Shield, Upload } from 'lucide-react';
import { apiRequest } from '@/lib/api';

const settingsLinks = [
  { title: 'Applications', detail: 'Manage client configuration and redirect URLs.', href: '/dashboard/applications', icon: Layers },
  { title: 'Invitations', detail: 'Invite users and manage pending invitations.', href: '/dashboard/invitations', icon: Send },
  { title: 'Email settings', detail: 'Review mail delivery configuration and delivery history.', href: '/dashboard/email', icon: Mail },
];

export default function GeneralSettingsPage() {
  const [windowMs, setWindowMs] = useState('900000');
  const [maxRequests, setMaxRequests] = useState('100');
  const [authMaxRequests, setAuthMaxRequests] = useState('10');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [oidcEnabled, setOidcEnabled] = useState(false);
  const [oidcLoading, setOidcLoading] = useState(true);
  const [oidcSaving, setOidcSaving] = useState(false);
  const [oidcStatus, setOidcStatus] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [loginNotifEnabled, setLoginNotifEnabled] = useState(true);
  const [loginNotifSaving, setLoginNotifSaving] = useState(false);
  const [loginNotifStatus, setLoginNotifStatus] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [requireAdmin2fa, setRequireAdmin2fa] = useState(false);
  const [requireAdmin2faSaving, setRequireAdmin2faSaving] = useState(false);
  const [requireAdmin2faStatus, setRequireAdmin2faStatus] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [backupBusy, setBackupBusy] = useState<'export' | 'import' | null>(null);
  const [backupStatus, setBackupStatus] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const backupInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let active = true;
    apiRequest<{ rateLimit: { windowMs: number; max: number; authMax: number } }>('/api/v1/settings/rate-limit')
      .then((res) => {
        if (!active) return;
        if (res.data?.rateLimit) {
          setWindowMs(String(res.data.rateLimit.windowMs));
          setMaxRequests(String(res.data.rateLimit.max));
          setAuthMaxRequests(String(res.data.rateLimit.authMax));
        }
        setLoading(false);
      });
    apiRequest<{ enabled: boolean }>('/api/v1/settings/oidc')
      .then((res) => {
        if (!active) return;
        if (typeof res.data?.enabled === 'boolean') {
          setOidcEnabled(res.data.enabled);
        }
        setOidcLoading(false);
      });
    apiRequest<{ enabled: boolean }>('/api/v1/settings/login-notifications')
      .then((res) => {
        if (!active) return;
        if (typeof res.data?.enabled === 'boolean') {
          setLoginNotifEnabled(res.data.enabled);
        }
      });
    apiRequest<{ required: boolean }>('/api/v1/settings/require-admin-2fa')
      .then((res) => {
        if (!active) return;
        if (typeof res.data?.required === 'boolean') {
          setRequireAdmin2fa(res.data.required);
        }
      });
    return () => {
      active = false;
    };
  }, []);

  const handleToggleOidc = async () => {
    const next = !oidcEnabled;
    setOidcSaving(true);
    setOidcStatus(null);
    const res = await apiRequest<{ enabled: boolean }>('/api/v1/settings/oidc', {
      method: 'POST',
      body: JSON.stringify({ enabled: next }),
    });
    setOidcSaving(false);
    if (res.error) {
      setOidcStatus({ type: 'error', text: res.error });
    } else if (typeof res.data?.enabled === 'boolean') {
      setOidcEnabled(res.data.enabled);
      setOidcStatus({
        type: 'success',
        text: res.data.enabled ? 'OpenID Connect (OIDC) is now enabled.' : 'OpenID Connect (OIDC) is now disabled.',
      });
    }
  };

  const handleToggleLoginNotif = async () => {
    const next = !loginNotifEnabled;
    setLoginNotifSaving(true);
    setLoginNotifStatus(null);
    const res = await apiRequest<{ enabled: boolean }>('/api/v1/settings/login-notifications', {
      method: 'POST',
      body: JSON.stringify({ enabled: next }),
    });
    setLoginNotifSaving(false);
    if (res.error) {
      setLoginNotifStatus({ type: 'error', text: res.error });
    } else if (typeof res.data?.enabled === 'boolean') {
      setLoginNotifEnabled(res.data.enabled);
      setLoginNotifStatus({
        type: 'success',
        text: res.data.enabled ? 'Login notifications enabled.' : 'Login notifications disabled.',
      });
    }
  };

  const handleToggleAdmin2fa = async () => {
    const next = !requireAdmin2fa;
    setRequireAdmin2faSaving(true);
    setRequireAdmin2faStatus(null);
    const res = await apiRequest<{ required: boolean }>('/api/v1/settings/require-admin-2fa', {
      method: 'POST',
      body: JSON.stringify({ required: next }),
    });
    setRequireAdmin2faSaving(false);
    if (res.error) {
      setRequireAdmin2faStatus({ type: 'error', text: res.error });
    } else if (typeof res.data?.required === 'boolean') {
      setRequireAdmin2fa(res.data.required);
      setRequireAdmin2faStatus({
        type: 'success',
        text: res.data.required ? '2FA is now required for all administrators.' : 'Admin 2FA requirement disabled.',
      });
    }
  };

  const handleExportBackup = async () => {
    setBackupBusy('export');
    setBackupStatus(null);
    const res = await apiRequest<{ backup: unknown }>('/api/v1/settings/backup/export');
    setBackupBusy(null);

    if (res.error || !res.data?.backup) {
      setBackupStatus({ type: 'error', text: res.error || 'Failed to export backup.' });
      return;
    }

    const blob = new Blob([JSON.stringify(res.data.backup, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `lootops-auth-backup-${new Date().toISOString().slice(0, 10)}.enc`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    setBackupStatus({ type: 'success', text: 'Encrypted backup downloaded. Only this website can decrypt it.' });
  };

  const handleImportBackup = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setBackupBusy('import');
    setBackupStatus(null);

    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const res = await apiRequest<{
        summary?: { users: number; applications: number; roles: number; memberships: number; settings: number };
      }>('/api/v1/settings/backup/import', {
        method: 'POST',
        body: JSON.stringify({ backup: parsed }),
      });

      if (res.error) {
        setBackupStatus({ type: 'error', text: res.error });
      } else {
        const s = res.data?.summary;
        setBackupStatus({
          type: 'success',
          text: s
            ? `Backup restored: ${s.users} users, ${s.applications} applications, ${s.roles} roles, ${s.memberships} memberships, ${s.settings} settings.`
            : 'Encrypted backup imported successfully.',
        });
      }
    } catch {
      setBackupStatus({ type: 'error', text: 'Invalid backup file. Please select a valid .enc backup file.' });
    } finally {
      setBackupBusy(null);
    }
  };

  const handleSaveRateLimit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setStatus(null);

    const res = await apiRequest<{ rateLimit: { windowMs: number; max: number; authMax: number } }>(
      '/api/v1/settings/rate-limit',
      {
        method: 'POST',
        body: JSON.stringify({
          windowMs: Number(windowMs),
          max: Number(maxRequests),
          authMax: Number(authMaxRequests),
        }),
      }
    );

    setSaving(false);
    if (res.error) {
      setStatus({ type: 'error', text: res.error });
    } else {
      setStatus({ type: 'success', text: 'Rate limiting settings saved.' });
    }
  };

  return (
    <div className="max-w-3xl space-y-6">
      <header>
        <h1>General settings</h1>
        <p className="mt-1 text-sm text-[#526170]">Find the settings for your applications, access, email, and rate limits.</p>
      </header>

      <ul className="divide-y divide-[#e6eded] overflow-hidden rounded-2xl border border-[#dbe5e5] bg-white">
        {settingsLinks.map(({ title, detail, href, icon: Icon }) => (
          <li key={href}>
            <Link href={href} className="flex min-h-16 items-center gap-3 p-4 hover:bg-[#f8fbfb] focus-visible:outline-offset-[-3px] sm:px-5">
              <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-[#effbf6] text-[#076550]"><Icon size={18} aria-hidden="true" /></span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-semibold text-[#0c163e]">{title}</span>
                <span className="mt-1 block text-sm text-[#526170]">{detail}</span>
              </span>
              <ArrowUpRight size={16} className="shrink-0 text-[#076550]" aria-hidden="true" />
            </Link>
          </li>
        ))}
      </ul>

      <section className="rounded-2xl border border-[#dbe5e5] bg-white p-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-[#effbf6] text-[#076550]">
              <KeyRound size={18} aria-hidden="true" />
            </span>
            <div>
              <h2 className="text-sm font-semibold text-[#0c163e]">OpenID Connect (OIDC)</h2>
              <p className="text-sm text-[#526170]">
                Turn OIDC authentication endpoints (<code className="text-xs">/oidc/*</code>) on or off without restarting the server.
              </p>
            </div>
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={oidcEnabled}
            disabled={oidcLoading || oidcSaving}
            onClick={handleToggleOidc}
            className={`inline-flex items-center gap-2 rounded-xl px-4 py-2 text-sm font-medium transition disabled:opacity-50 ${
              oidcEnabled
                ? 'bg-[#076550] text-white hover:bg-[#055240]'
                : 'border border-[#dbe5e5] bg-[#f8fbfb] text-[#0c163e] hover:bg-[#eef4f4]'
            }`}
          >
            {oidcSaving ? 'Updating...' : oidcEnabled ? 'Enabled (Turn off)' : 'Disabled (Turn on)'}
          </button>
        </div>

        {oidcStatus && (
          <p className={`mt-3 text-sm ${oidcStatus.type === 'error' ? 'text-red-600' : 'text-[#076550]'}`}>
            {oidcStatus.text}
          </p>
        )}
      </section>

      <section className="rounded-2xl border border-[#dbe5e5] bg-white p-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-[#effbf6] text-[#076550]">
              <Bell size={18} aria-hidden="true" />
            </span>
            <div>
              <h2 className="text-sm font-semibold text-[#0c163e]">Login Notifications</h2>
              <p className="text-sm text-[#526170]">
                Send an email alert with timestamp, IP address, and device whenever a user signs in.
              </p>
            </div>
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={loginNotifEnabled}
            disabled={loginNotifSaving}
            onClick={handleToggleLoginNotif}
            className={`inline-flex items-center gap-2 rounded-xl px-4 py-2 text-sm font-medium transition disabled:opacity-50 ${
              loginNotifEnabled
                ? 'bg-[#076550] text-white hover:bg-[#055240]'
                : 'border border-[#dbe5e5] bg-[#f8fbfb] text-[#0c163e] hover:bg-[#eef4f4]'
            }`}
          >
            {loginNotifSaving ? 'Updating...' : loginNotifEnabled ? 'Enabled (Turn off)' : 'Disabled (Turn on)'}
          </button>
        </div>

        {loginNotifStatus && (
          <p className={`mt-3 text-sm ${loginNotifStatus.type === 'error' ? 'text-red-600' : 'text-[#076550]'}`}>
            {loginNotifStatus.text}
          </p>
        )}
      </section>

      <section className="rounded-2xl border border-[#dbe5e5] bg-white p-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-[#effbf6] text-[#076550]">
              <Shield size={18} aria-hidden="true" />
            </span>
            <div>
              <h2 className="text-sm font-semibold text-[#0c163e]">Require 2FA for Administrators</h2>
              <p className="text-sm text-[#526170]">
                Enforce Two-Factor Authentication for all Super Admin accounts.
              </p>
            </div>
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={requireAdmin2fa}
            disabled={requireAdmin2faSaving}
            onClick={handleToggleAdmin2fa}
            className={`inline-flex items-center gap-2 rounded-xl px-4 py-2 text-sm font-medium transition disabled:opacity-50 ${
              requireAdmin2fa
                ? 'bg-[#076550] text-white hover:bg-[#055240]'
                : 'border border-[#dbe5e5] bg-[#f8fbfb] text-[#0c163e] hover:bg-[#eef4f4]'
            }`}
          >
            {requireAdmin2faSaving ? 'Updating...' : requireAdmin2fa ? 'Required (Turn off)' : 'Optional (Require)'}
          </button>
        </div>

        {requireAdmin2faStatus && (
          <p className={`mt-3 text-sm ${requireAdmin2faStatus.type === 'error' ? 'text-red-600' : 'text-[#076550]'}`}>
            {requireAdmin2faStatus.text}
          </p>
        )}
      </section>

      <section className="rounded-2xl border border-[#dbe5e5] bg-white p-5">
        <div className="flex items-center gap-3">
          <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-[#effbf6] text-[#076550]">
            <Gauge size={18} aria-hidden="true" />
          </span>
          <div>
            <h2 className="text-sm font-semibold text-[#0c163e]">Rate limiting</h2>
            <p className="text-sm text-[#526170]">Configure request thresholds stored in system settings.</p>
          </div>
        </div>

        <form onSubmit={handleSaveRateLimit} className="mt-5 space-y-4">
          <div className="grid gap-4 sm:grid-cols-3">
            <label className="block">
              <span className="block text-xs font-medium text-[#526170]">Window (ms)</span>
              <input
                type="number"
                min={1000}
                step={1000}
                required
                disabled={loading || saving}
                value={windowMs}
                onChange={(e) => setWindowMs(e.target.value)}
                className="mt-1 w-full rounded-xl border border-[#dbe5e5] px-3 py-2 text-sm text-[#0c163e] focus:border-[#076550] focus:outline-none"
              />
            </label>
            <label className="block">
              <span className="block text-xs font-medium text-[#526170]">Max requests</span>
              <input
                type="number"
                min={1}
                required
                disabled={loading || saving}
                value={maxRequests}
                onChange={(e) => setMaxRequests(e.target.value)}
                className="mt-1 w-full rounded-xl border border-[#dbe5e5] px-3 py-2 text-sm text-[#0c163e] focus:border-[#076550] focus:outline-none"
              />
            </label>
            <label className="block">
              <span className="block text-xs font-medium text-[#526170]">Auth max requests</span>
              <input
                type="number"
                min={1}
                required
                disabled={loading || saving}
                value={authMaxRequests}
                onChange={(e) => setAuthMaxRequests(e.target.value)}
                className="mt-1 w-full rounded-xl border border-[#dbe5e5] px-3 py-2 text-sm text-[#0c163e] focus:border-[#076550] focus:outline-none"
              />
            </label>
          </div>

          {status && (
            <p className={`text-sm ${status.type === 'error' ? 'text-red-600' : 'text-[#076550]'}`}>
              {status.text}
            </p>
          )}

          <button
            type="submit"
            disabled={loading || saving}
            className="inline-flex items-center gap-2 rounded-xl bg-[#076550] px-4 py-2 text-sm font-medium text-white hover:bg-[#055240] disabled:opacity-50"
          >
            <Save size={16} aria-hidden="true" />
            {saving ? 'Saving...' : 'Save rate limits'}
          </button>
        </form>
      </section>

      <section className="rounded-2xl border border-[#dbe5e5] bg-white p-5">
        <div className="flex items-center gap-3">
          <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-[#effbf6] text-[#076550]">
            <Shield size={18} aria-hidden="true" />
          </span>
          <div>
            <h2 className="text-sm font-semibold text-[#0c163e]">Encrypted Backup &amp; Restore</h2>
            <p className="text-sm text-[#526170]">
              Export or import an AES-256-GCM encrypted backup bound to this website. Other websites cannot decrypt it.
            </p>
          </div>
        </div>

        <div className="mt-5 flex flex-wrap items-center gap-3">
          <button
            type="button"
            disabled={backupBusy !== null}
            onClick={handleExportBackup}
            className="inline-flex items-center gap-2 rounded-xl bg-[#076550] px-4 py-2 text-sm font-medium text-white hover:bg-[#055240] disabled:opacity-50"
          >
            <Download size={16} aria-hidden="true" />
            {backupBusy === 'export' ? 'Exporting...' : 'Export encrypted backup'}
          </button>

          <input
            ref={backupInputRef}
            type="file"
            accept=".enc,.json"
            onChange={handleImportBackup}
            className="hidden"
          />
          <button
            type="button"
            disabled={backupBusy !== null}
            onClick={() => backupInputRef.current?.click()}
            className="inline-flex items-center gap-2 rounded-xl border border-[#dbe5e5] bg-[#f8fbfb] px-4 py-2 text-sm font-medium text-[#0c163e] hover:bg-[#eef4f4] disabled:opacity-50"
          >
            <Upload size={16} aria-hidden="true" />
            {backupBusy === 'import' ? 'Importing...' : 'Import encrypted backup'}
          </button>
        </div>

        {backupStatus && (
          <p className={`mt-3 text-sm ${backupStatus.type === 'error' ? 'text-red-600' : 'text-[#076550]'}`}>
            {backupStatus.text}
          </p>
        )}
      </section>
    </div>
  );
}
