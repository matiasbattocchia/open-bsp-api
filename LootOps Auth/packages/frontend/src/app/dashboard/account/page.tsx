'use client';

import { useEffect, useState, type FormEvent } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { apiRequest, STORAGE_AUTH_URL } from '@/lib/api';
import { useAuth, type User } from '@/lib/auth-context';

interface Session {
  id: string;
  ipAddress: string | null;
  createdAt: string;
  expiresAt: string;
  current: boolean;
}

const panel = 'min-w-0 rounded-2xl border border-[#dbe5e5] bg-white p-4 sm:p-6';
const field = 'mt-1 block min-h-11 w-full rounded-xl border border-[#bfcdcf] bg-[#f8fbfb] px-3 text-sm font-normal text-[#0c163e]';
const button = 'min-h-11 rounded-xl bg-[#0c163e] px-4 text-sm font-semibold text-white hover:bg-[#1c2c58] disabled:opacity-60';
const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function ProfileAvatar({ user }: { user: User }) {
  const [failed, setFailed] = useState(false);
  const url = user.avatarUrl && URL.canParse(user.avatarUrl) ? new URL(user.avatarUrl) : null;
  const image = url?.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  return (
    <span aria-hidden="true" className="grid h-12 w-12 shrink-0 place-items-center overflow-hidden rounded-xl bg-[#effbf6] text-sm font-semibold text-[#076550]">
      {image && !failed ? <Image src={image} alt="" width={48} height={48} unoptimized referrerPolicy="no-referrer" onError={() => setFailed(true)} className="h-full w-full object-cover" /> : (user.name || user.email).slice(0, 2).toUpperCase()}
    </span>
  );
}

function AccountForm({ user, refreshUser }: { user: User; refreshUser: () => Promise<void> }) {
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);
  const split = 'first_name' in user;

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const name = String(data.get('name')).trim();
    const avatarUrl = String(data.get('avatar')).trim() || null;
    const identity = split ? { firstName: name, lastName: String(data.get('lastName')).trim() } : { name };
    setSaving(true);
    setNotice(null);
    const result = await apiRequest(`${STORAGE_AUTH_URL}/auth/me`, {
      method: 'PUT',
      body: JSON.stringify({ name, avatar: avatarUrl }),
    });
    if (!result.error) await refreshUser();
    setSaving(false);
    setNotice(result.error ? { text: result.error, error: true } : { text: 'Profile updated.' });
  };

  return (
    <form onSubmit={save} className={`${panel} space-y-4`}>
      <div className="flex items-center gap-3">
        <ProfileAvatar key={user.avatarUrl ?? 'initials'} user={user} />
        <div className="min-w-0">
          <h2 className="font-semibold text-[#0c163e]">Profile</h2>
          <p className="mt-1 text-sm text-[#526170]">{user.email}</p>
        </div>
      </div>
      <label className="block text-sm font-medium">{split ? 'First name' : 'Display name'}
        <input className={field} name="name" autoComplete={split ? 'given-name' : 'name'} maxLength={split ? 100 : 200} defaultValue={(split ? user.first_name : user.name) ?? ''} />
      </label>
      {split && <label className="block text-sm font-medium">Last name
        <input className={field} name="lastName" autoComplete="family-name" maxLength={100} defaultValue={user.last_name ?? ''} />
      </label>}
      <label className="block text-sm font-medium">Profile image URL
        <input className={field} name="avatar" type="url" maxLength={2048} placeholder="https://example.com/avatar.png" defaultValue={user.avatarUrl ?? ''} />
        <span className="mt-1 block text-xs font-normal text-[#526170]">Use an HTTPS link. Leave it blank to remove the image.</span>
      </label>
      {notice && <Notice {...notice} />}
      <button className={button} disabled={saving}>{saving ? 'Saving…' : 'Save profile'}</button>
    </form>
  );
}

function Notice({ text, error }: { text: string; error?: boolean }) {
  return <p role={error ? 'alert' : 'status'} className={`rounded-lg p-3 text-sm ${error ? 'bg-rose-50 text-rose-700' : 'bg-[#effbf6] text-[#076550]'}`}>{text}</p>;
}

function PersonalSessions() {
  const [sessions, setSessions] = useState<Session[] | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void apiRequest<{ sessions: Session[] }>('/api/v1/auth/sessions', { signal: controller.signal }).then((result) => {
      if (controller.signal.aborted) return;
      setSessions(result.data?.sessions ?? []);
      if (result.error) setNotice({ text: result.error, error: true });
    });
    return () => controller.abort();
  }, []);

  const revoke = async (id: string) => {
    if (!window.confirm('Sign out this session?')) return;
    setPending(id);
    setNotice(null);
    const result = await apiRequest(`/api/v1/auth/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
    setPending(null);
    if (!result.error) setSessions((items) => items?.filter((session) => session.id !== id) ?? []);
    setNotice(result.error ? { text: result.error, error: true } : { text: 'Session signed out.' });
  };

  return (
    <section className={`${panel} space-y-4`} aria-labelledby="personal-sessions-title">
      <h2 id="personal-sessions-title" className="font-semibold text-[#0c163e]">Your active sessions</h2>
      {notice && <Notice {...notice} />}
      {sessions === null && <p role="status" className="text-sm text-[#526170]">Loading sessions…</p>}
      {sessions?.length === 0 && !notice?.error && <p className="text-sm text-[#526170]">No active sessions.</p>}
      <ul className="divide-y divide-[#e6eded]">
        {sessions?.map((session) => (
          <li key={session.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
            <div className="min-w-0 text-sm">
              <p className="font-semibold text-[#0c163e]">{session.current ? 'Current session' : 'Other session'}</p>
              <p className="mt-1 text-[#526170]">{session.ipAddress || 'IP address unavailable'} · Started {date.format(new Date(session.createdAt))}</p>
              <p className="text-[#526170]">Expires {date.format(new Date(session.expiresAt))}</p>
            </div>
            {!session.current && <button className="min-h-11 rounded-xl border border-[#cddcda] px-3 text-sm font-semibold text-[#076550] hover:bg-[#effbf6] disabled:opacity-60" disabled={pending !== null} onClick={() => void revoke(session.id)}>
              {pending === session.id ? 'Signing out…' : 'Sign out session'}
            </button>}
          </li>
        ))}
      </ul>
    </section>
  );
}

function TwoFactorCard() {
  const [status, setStatus] = useState<{ totpEnabled: boolean; emailOtpEnabled: boolean; remainingRecoveryCodes: number } | null>(null);

  useEffect(() => {
    void apiRequest<{ totpEnabled: boolean; emailOtpEnabled: boolean; remainingRecoveryCodes: number }>('/api/v1/auth/2fa/status').then((res) => {
      if (res.data) setStatus(res.data);
    });
  }, []);

  return (
    <section className={`${panel} space-y-4`} aria-labelledby="two-factor-title">
      <div>
        <h2 id="two-factor-title" className="font-semibold text-[#0c163e]">Two-factor authentication (2FA)</h2>
        <p className="mt-1 text-sm text-[#526170]">
          Configure Authenticator App (TOTP), Email OTP, and backup recovery codes.
        </p>
      </div>
      {status && (
        <ul className="space-y-1 text-sm text-[#25334a]">
          <li>Authenticator App (TOTP): <strong>{status.totpEnabled ? 'Enabled' : 'Disabled'}</strong></li>
          <li>Email OTP (5 min): <strong>{status.emailOtpEnabled ? 'Enabled' : 'Disabled'}</strong></li>
          <li>Unused recovery codes: <strong>{status.remainingRecoveryCodes}</strong></li>
        </ul>
      )}
      <Link href="/settings/security" className={`inline-flex items-center ${button}`}>
        Manage 2FA in Security Settings
      </Link>
    </section>
  );
}

export default function AccountPage() {
  const { user, refreshUser } = useAuth();
  if (!user) return null;
  return (
    <div className="max-w-5xl space-y-5">
      <header>
        <h1>My account</h1>
        <p className="mt-1 text-sm text-[#526170]">Manage your profile, 2FA security, and sign-in sessions.</p>
      </header>
      <div className="grid gap-4 md:grid-cols-2">
        <AccountForm key={`${user.id}:${'first_name' in user}`} user={user} refreshUser={refreshUser} />
        <TwoFactorCard />
        <PersonalSessions />
      </div>
    </div>
  );
}
