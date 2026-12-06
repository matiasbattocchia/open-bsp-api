'use client';

import React, { useEffect, useRef, useState } from 'react';
import { apiRequest } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import {
  Users,
  Search,
  Shield,
  ShieldAlert,
  CheckCircle,
  Lock,
  Pencil,
  Trash2,
  Send,
  X,
  Globe,
  Check,
  KeyRound,
} from 'lucide-react';
import Link from 'next/link';
import Image from 'next/image';

interface UserApp {
  id: string;
  name: string;
  client_id?: string;
}

interface DirectoryUser {
  id: string;
  email: string;
  name?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  avatarUrl?: string | null;
  avatar_url?: string | null;
  status?: string;
  is_active?: boolean;
  is_suspended?: boolean;
  isSuperAdmin?: boolean;
  twoFactorEnabled?: boolean;
  emailOtpEnabled?: boolean;
  failedLoginAttempts?: number;
  lockedUntil?: string | null;
  userTwoFactor?: { enforceRequired?: boolean } | null;
  totpConfiguration?: { label: string; isVerified: boolean } | null;
  roles?: (string | { role?: { name?: string } })[];
  applications?: UserApp[];
  createdAt?: string;
  created_at?: string;
}

function userName(user: DirectoryUser) {
  return user.name || [user.first_name, user.last_name].filter(Boolean).join(' ');
}

function userStatus(user: DirectoryUser) {
  return user.status ?? (user.is_suspended ? 'SUSPENDED' : user.is_active === false ? 'DISABLED' : 'ACTIVE');
}

function avatarAddress(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : '';
  } catch {
    return '';
  }
}

function UserAvatar({ email, url }: { email: string; url: string }) {
  const [failed, setFailed] = useState(false);
  return (
    <span aria-hidden="true" className="grid h-9 w-9 shrink-0 place-items-center overflow-hidden rounded-xl bg-[#effbf6] font-semibold text-[#076550]">
      {url && !failed ? <Image src={url} alt="" width={36} height={36} unoptimized referrerPolicy="no-referrer" onError={() => setFailed(true)} className="h-full w-full object-cover" /> : email.slice(0, 1).toUpperCase()}
    </span>
  );
}

function ProfileEditor({ user, splitName, onClose, onSaved }: {
  user: DirectoryUser;
  splitName: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(splitName ? user.first_name ?? '' : userName(user));
  const [lastName, setLastName] = useState(user.last_name ?? '');
  const [avatar, setAvatar] = useState(user.avatarUrl ?? user.avatar_url ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const preview = avatarAddress(avatar);
  const fieldClass = 'mt-1.5 min-h-11 w-full rounded-xl border border-[#bfcdcf] bg-[#f8fbfb] px-3 text-sm text-[#0c163e]';

  useEffect(() => {
    const editor = dialog.current;
    editor?.showModal();
    return () => editor?.close();
  }, []);

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving) return;
    if (avatar.trim() && !preview) {
      setError('Enter a valid HTTPS image URL.');
      return;
    }
    setError('');
    setSaving(true);
    const identity = splitName ? { firstName: name.trim(), lastName: lastName.trim() } : { name: name.trim() };
    const result = await apiRequest(`/api/v1/users/${encodeURIComponent(user.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ ...identity, avatarUrl: avatar.trim() || null }),
    });
    setSaving(false);
    if (result.error) setError(result.error);
    else onSaved();
  };

  return (
    <dialog ref={dialog} aria-labelledby="edit-user-title" onCancel={(event) => { event.preventDefault(); if (!saving) onClose(); }}
      className="m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-md overflow-y-auto rounded-2xl border border-[#dbe5e5] bg-white p-5 shadow-xl backdrop:bg-[#0c163e]/35 sm:p-6">
      <form onSubmit={save} aria-busy={saving} className="space-y-5">
        <header className="flex items-center gap-3">
          <UserAvatar key={preview} email={user.email} url={preview} />
          <div className="min-w-0 flex-1">
            <h2 id="edit-user-title" className="text-xl font-semibold text-[#0c163e]">Edit profile</h2>
            <p className="break-all text-sm text-[#526170]">{user.email}</p>
          </div>
          <button type="button" disabled={saving} onClick={onClose} aria-label="Close editor" className="rounded-lg p-2 text-[#526170] hover:bg-[#effbf6]"><X size={18} aria-hidden="true" /></button>
        </header>
        {error && <p role="alert" className="rounded-xl bg-rose-50 p-3 text-sm text-rose-700">{error}</p>}
        <div className={splitName ? 'grid gap-3 sm:grid-cols-2' : undefined}>
          <label className="block text-sm font-semibold text-[#25334a]">
            {splitName ? 'First name' : 'Display name'}
            <input autoFocus value={name} onChange={(event) => setName(event.target.value)} maxLength={splitName ? 100 : 200} className={fieldClass} />
          </label>
          {splitName && <label className="block text-sm font-semibold text-[#25334a]">
            Last name
            <input value={lastName} onChange={(event) => setLastName(event.target.value)} maxLength={100} className={fieldClass} />
          </label>}
        </div>
        <div>
          <label className="block text-sm font-semibold text-[#25334a]">
            Profile image URL
            <input type="url" value={avatar} onChange={(event) => setAvatar(event.target.value)} maxLength={2048} placeholder="https://example.com/avatar.png" aria-describedby="avatar-help" className={fieldClass} />
          </label>
          <p id="avatar-help" className="mt-1.5 text-xs text-[#526170]">Use an HTTPS image link. Leave it blank to show initials.</p>
        </div>
        <footer className="flex justify-end gap-2 border-t border-[#e6eded] pt-4">
          <button type="button" disabled={saving} onClick={onClose} className="min-h-10 rounded-xl border border-[#cddcda] px-4 text-sm font-semibold text-[#25334a] hover:bg-[#f8fbfb]">Cancel</button>
          <button type="submit" disabled={saving} className="min-h-10 rounded-xl bg-[#0c163e] px-4 text-sm font-semibold text-white hover:bg-[#1c2c58] disabled:opacity-60">{saving ? 'Saving…' : 'Save changes'}</button>
        </footer>
      </form>
    </dialog>
  );
}


function WebsiteAccessDialog({ user, onClose, onUpdated }: {
  user: DirectoryUser;
  onClose: () => void;
  onUpdated: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [apps, setApps] = useState<Array<{ id: string; name: string; client_id: string; has_access: boolean }>>([]);
  const [loading, setLoading] = useState(true);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const el = dialog.current;
    el?.showModal();
    return () => el?.close();
  }, []);

  const loadApps = async () => {
    setLoading(true);
    const res = await apiRequest<{ applications: Array<{ id: string; name: string; client_id: string; has_access: boolean }> }>(
      `/api/v1/users/${encodeURIComponent(user.id)}/applications`
    );
    if (res.data?.applications) {
      setApps(res.data.applications);
    } else {
      setError('Could not load websites');
    }
    setLoading(false);
  };

  useEffect(() => {
    void loadApps();
  }, [user.id]);

  const toggleAccess = async (appId: string, currentlyAllowed: boolean) => {
    setTogglingId(appId);
    setError('');
    if (currentlyAllowed) {
      const res = await apiRequest(`/api/v1/users/${encodeURIComponent(user.id)}/applications/${encodeURIComponent(appId)}`, {
        method: 'DELETE',
      });
      if (res.error) setError(res.error);
    } else {
      const res = await apiRequest(`/api/v1/users/${encodeURIComponent(user.id)}/applications`, {
        method: 'POST',
        body: JSON.stringify({ applicationId: appId }),
      });
      if (res.error) setError(res.error);
    }
    setTogglingId(null);
    void loadApps();
    onUpdated();
  };

  return (
    <dialog
      ref={dialog}
      aria-labelledby="website-access-title"
      onCancel={(e) => { e.preventDefault(); onClose(); }}
      className="m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-lg overflow-y-auto rounded-2xl border border-[#dbe5e5] bg-white p-5 shadow-xl backdrop:bg-[#0c163e]/35 sm:p-6"
    >
      <div className="space-y-4">
        <header className="flex items-center justify-between gap-3 border-b border-[#e6eded] pb-3">
          <div className="flex items-center gap-2.5">
            <span className="grid h-10 w-10 place-items-center rounded-xl bg-indigo-50 text-indigo-600">
              <Globe size={20} aria-hidden="true" />
            </span>
            <div>
              <h2 id="website-access-title" className="text-lg font-semibold text-[#0c163e]">Website & Application Access</h2>
              <p className="text-xs text-[#526170]">{user.email}</p>
            </div>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-lg p-2 text-[#526170] hover:bg-[#effbf6]">
            <X size={18} aria-hidden="true" />
          </button>
        </header>

        {error && <p role="alert" className="rounded-xl bg-rose-50 p-3 text-xs text-rose-700">{error}</p>}

        <p className="text-xs text-[#526170]">
          Allow or restrict which websites and applications this user can authenticate to:
        </p>

        {loading ? (
          <div className="py-8 text-center text-xs text-[#526170]">Loading applications...</div>
        ) : apps.length === 0 ? (
          <div className="py-6 text-center text-xs text-[#526170]">No registered applications found.</div>
        ) : (
          <div className="divide-y divide-[#e6eded] rounded-xl border border-[#e6eded] overflow-hidden">
            {apps.map((app) => (
              <div key={app.id} className="flex items-center justify-between p-3.5 hover:bg-[#f8fbfb]">
                <div className="min-w-0 flex-1 pr-3">
                  <p className="text-sm font-semibold text-[#0c163e]">{app.name}</p>
                  <p className="text-xs font-mono text-[#526170]">Client ID: {app.client_id}</p>
                </div>
                <button
                  type="button"
                  disabled={togglingId === app.id}
                  onClick={() => void toggleAccess(app.id, app.has_access)}
                  className={`inline-flex min-h-9 items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                    app.has_access
                      ? 'bg-emerald-50 text-emerald-700 border border-emerald-200 hover:bg-rose-50 hover:text-rose-700 hover:border-rose-200'
                      : 'bg-slate-100 text-slate-700 hover:bg-indigo-50 hover:text-indigo-700'
                  }`}
                >
                  {togglingId === app.id ? (
                    'Updating…'
                  ) : app.has_access ? (
                    <>
                      <Check size={14} className="text-emerald-600" />
                      <span>Allowed</span>
                    </>
                  ) : (
                    <span>+ Allow</span>
                  )}
                </button>
              </div>
            ))}
          </div>
        )}

        <footer className="flex justify-end pt-3 border-t border-[#e6eded]">
          <button
            type="button"
            onClick={onClose}
            className="min-h-10 rounded-xl bg-[#0c163e] px-4 text-xs font-semibold text-white hover:bg-[#1c2c58]"
          >
            Done
          </button>
        </footer>
      </div>
    </dialog>
  );
}

function Manage2FAModal({ user, onClose, onUpdated }: { user: DirectoryUser; onClose: () => void; onUpdated: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [emailOtp, setEmailOtp] = useState(Boolean(user.emailOtpEnabled));
  const [enforceRequired, setEnforceRequired] = useState(Boolean(user.userTwoFactor?.enforceRequired));
  const [totpActive, setTotpActive] = useState(Boolean(user.twoFactorEnabled));

  useEffect(() => {
    const node = dialog.current;
    if (node && !node.open) node.showModal();
    return () => { if (node?.open) node.close(); };
  }, []);

  const update2FA = async (payload: { emailOtpEnabled?: boolean; enforceRequired?: boolean; resetTotp?: boolean; unlock?: boolean }) => {
    setBusy(true);
    setError('');
    const res = await apiRequest(`/api/v1/users/${encodeURIComponent(user.id)}/2fa`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    setBusy(false);
    if (res.error) {
      setError(res.error);
      return;
    }
    if (typeof payload.emailOtpEnabled === 'boolean') setEmailOtp(payload.emailOtpEnabled);
    if (typeof payload.enforceRequired === 'boolean') setEnforceRequired(payload.enforceRequired);
    if (payload.resetTotp) setTotpActive(false);
    onUpdated();
  };

  return (
    <dialog
      ref={dialog}
      aria-labelledby="manage-2fa-title"
      onCancel={(e) => { e.preventDefault(); onClose(); }}
      className="m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-md overflow-y-auto rounded-2xl border border-[#dbe5e5] bg-white p-5 shadow-xl backdrop:bg-[#0c163e]/35 sm:p-6"
    >
      <div className="space-y-4">
        <header className="flex items-center justify-between gap-3 border-b border-[#e6eded] pb-3">
          <div className="flex items-center gap-2.5">
            <span className="grid h-10 w-10 place-items-center rounded-xl bg-[#effbf6] text-[#076550]">
              <KeyRound size={20} aria-hidden="true" />
            </span>
            <div>
              <h2 id="manage-2fa-title" className="text-base font-semibold text-[#0c163e]">Manage 2FA</h2>
              <p className="text-xs text-[#526170]">{user.email}</p>
            </div>
          </div>
          <button type="button" aria-label="Close" onClick={onClose} className="grid h-9 w-9 place-items-center rounded-lg text-[#526170] hover:bg-slate-100"><X size={18} /></button>
        </header>

        {error && <p className="rounded-lg bg-rose-50 p-3 text-sm text-rose-700">{error}</p>}

        <div className="space-y-3">
          <div className="flex items-center justify-between rounded-xl border border-[#e6eded] p-3">
            <div>
              <p className="text-sm font-semibold text-[#0c163e]">Email OTP (2FA)</p>
              <p className="text-xs text-[#526170]">{emailOtp ? 'Enabled' : 'Disabled'}</p>
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={() => void update2FA({ emailOtpEnabled: !emailOtp })}
              className={`rounded-lg px-3 py-1.5 text-xs font-semibold ${emailOtp ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-700'}`}
            >
              {emailOtp ? 'Disable' : 'Enable'}
            </button>
          </div>

          <div className="flex items-center justify-between rounded-xl border border-[#e6eded] p-3">
            <div>
              <p className="text-sm font-semibold text-[#0c163e]">Authenticator App (TOTP)</p>
              <p className="text-xs text-[#526170]">
                {totpActive ? `Enabled (${user.totpConfiguration?.label || 'TOTP'})` : 'Not configured'}
              </p>
            </div>
            {totpActive && (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  if (window.confirm('Reset Authenticator App for this user?')) {
                    void update2FA({ resetTotp: true });
                  }
                }}
                className="rounded-lg bg-rose-50 px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-100"
              >
                Reset TOTP
              </button>
            )}
          </div>

          <div className="flex items-center justify-between rounded-xl border border-[#e6eded] p-3">
            <div>
              <p className="text-sm font-semibold text-[#0c163e]">Require 2FA for User</p>
              <p className="text-xs text-[#526170]">{enforceRequired ? 'Required' : 'Optional'}</p>
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={() => void update2FA({ enforceRequired: !enforceRequired })}
              className={`rounded-lg px-3 py-1.5 text-xs font-semibold ${enforceRequired ? 'bg-[#0c163e] text-white' : 'bg-slate-100 text-slate-700'}`}
            >
              {enforceRequired ? 'Required' : 'Optional'}
            </button>
          </div>

          {(user.failedLoginAttempts ?? 0) > 0 && (
            <div className="flex items-center justify-between rounded-xl border border-amber-200 bg-amber-50 p-3">
              <div>
                <p className="text-sm font-semibold text-amber-900">Failed Attempts: {user.failedLoginAttempts}</p>
                <p className="text-xs text-amber-700">Clear failed login/2FA attempts &amp; unlock</p>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => void update2FA({ unlock: true })}
                className="rounded-lg bg-amber-700 px-3 py-1.5 text-xs font-semibold text-white"
              >
                Unlock
              </button>
            </div>
          )}
        </div>

        <footer className="flex justify-end border-t border-[#e6eded] pt-3">
          <button type="button" onClick={onClose} className="min-h-10 rounded-xl bg-[#0c163e] px-4 text-xs font-semibold text-white hover:bg-[#1c2c58]">
            Done
          </button>
        </footer>
      </div>
    </dialog>
  );
}

export default function UsersPage() {
  const { user: signedInUser, hasPermission, refreshUser } = useAuth();
  const [users, setUsers] = useState<DirectoryUser[]>([]);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [twoFactorFilter, setTwoFactorFilter] = useState('');
  const [loading, setLoading] = useState(true);
  const [actionMessage, setActionMessage] = useState('');
  const [loadError, setLoadError] = useState<string | false>(false);
  const [appliedSearch, setAppliedSearch] = useState('');
  const [supportsSessionActions, setSupportsSessionActions] = useState(false);
  const [editingUser, setEditingUser] = useState<DirectoryUser | null>(null);
  const [managingWebsitesUser, setManagingWebsitesUser] = useState<DirectoryUser | null>(null);
  const [managing2FAUser, setManaging2FAUser] = useState<DirectoryUser | null>(null);
  const latestRequest = useRef(0);

  const fetchUsers = async (term = appliedSearch, status = statusFilter, twoFactor = twoFactorFilter) => {
    const request = ++latestRequest.current;
    setLoading(true);
    setLoadError(false);
    const query = new URLSearchParams({ search: term });
    if (status) query.set('status', status);
    if (twoFactor) query.set('twoFactor', twoFactor);

    const res = await apiRequest<{ data?: DirectoryUser[]; users?: DirectoryUser[] }>(`/api/v1/users?${query}`);
    if (request !== latestRequest.current) return;
    const needle = term.toLowerCase();
    const rustUsers = res.data?.users?.filter((user) =>
      (!status || userStatus(user) === status) && `${userName(user)} ${user.email}`.toLowerCase().includes(needle),
    );
    const results = res.data?.data ?? rustUsers;
    setUsers(results ?? []);
    setSupportsSessionActions(Array.isArray(res.data?.data));
    setLoadError(!results ? (res.error || 'Could not load users') : false);
    setLoading(false);
  };

  useEffect(() => {
    fetchUsers();
  }, [statusFilter, twoFactorFilter, appliedSearch]);

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const term = search.trim();
    if (term === appliedSearch) void fetchUsers();
    else setAppliedSearch(term);
  };

  const handleSuspend = async (userId: string) => {
    if (!confirm('Are you sure you want to suspend this user? All active sessions will be terminated immediately.')) return;
    const res = await apiRequest(`/api/v1/users/${userId}/suspend`, { method: 'POST' });
    if (!res.error) {
      setActionMessage('User suspended');
      fetchUsers();
    }
  };

  const handleActivate = async (userId: string) => {
    const res = await apiRequest(`/api/v1/users/${userId}/activate`, { method: 'POST' });
    if (!res.error) {
      setActionMessage('User account activated');
      fetchUsers();
    }
  };

  const handleRevokeSessions = async (userId: string) => {
    const res = await apiRequest(`/api/v1/users/${userId}/revoke-sessions`, { method: 'POST' });
    if (!res.error) {
      setActionMessage('All user sessions revoked');
    }
  };

  const handleDelete = async (userId: string) => {
    if (!confirm('Are you sure you want to permanently delete this user? This action cannot be undone.')) return;
    const res = await apiRequest(`/api/v1/users/${userId}`, { method: 'DELETE' });
    if (!res.error) {
      setActionMessage('User deleted');
      fetchUsers();
    }
  };

  const hasFilters = Boolean(appliedSearch || statusFilter);
  const controlClass = 'min-h-11 rounded-xl border border-[#bfcdcf] bg-[#f8fbfb] text-sm text-[#25334a]';
  const actionClass = 'grid h-9 w-9 shrink-0 place-items-center rounded-lg text-[#526170] hover:bg-[#effbf6] hover:text-[#076550] disabled:opacity-40';

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-[#0c163e]">Users</h1>
          <p className="mt-1 text-sm text-[#526170]">Manage accounts, roles, and access.</p>
        </div>
        <Link href="/dashboard/invitations" className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-[#0c163e] px-4 text-sm font-semibold text-white hover:bg-[#1c2c58]">
          <Send size={15} aria-hidden="true" /> Invite user
        </Link>
      </header>

      {actionMessage && (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-[#d5f1e7] bg-[#effbf6] px-4 py-2 text-sm text-[#076550]">
          <span role="status">{actionMessage}</span>
          <button type="button" aria-label="Dismiss message" onClick={() => setActionMessage('')} className={actionClass}><X size={16} aria-hidden="true" /></button>
        </div>
      )}

      <section aria-label="User directory" aria-busy={loading} className="overflow-hidden rounded-2xl border border-[#dbe5e5] bg-white">
        <form onSubmit={handleSearchSubmit} className="flex flex-wrap items-end gap-3 border-b border-[#e6eded] p-4 sm:p-5">
          <div className="min-w-[min(100%,14rem)] flex-1">
            <label htmlFor="directory-search" className="mb-1.5 block text-sm font-semibold text-[#25334a]">Search users</label>
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#526170]" aria-hidden="true" />
              <input id="directory-search" type="search" value={search} onChange={(e) => setSearch(e.target.value)}
                placeholder="Name or email address" className={controlClass + ' w-full pl-9 pr-3 placeholder:text-[#667481]'} />
            </div>
          </div>
          <div>
            <label htmlFor="directory-status" className="mb-1.5 block text-sm font-semibold text-[#25334a]">Status</label>
            <select id="directory-status" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className={controlClass + ' px-3'}>
              <option value="">All statuses</option>
              <option value="ACTIVE">Active</option>
              <option value="SUSPENDED">Suspended</option>
              <option value="DISABLED">Disabled</option>
            </select>
          </div>
          <div>
            <label htmlFor="directory-2fa" className="mb-1.5 block text-sm font-semibold text-[#25334a]">2FA</label>
            <select id="directory-2fa" value={twoFactorFilter} onChange={(e) => setTwoFactorFilter(e.target.value)} className={controlClass + ' px-3'}>
              <option value="">All 2FA</option>
              <option value="enabled">2FA Enabled</option>
              <option value="disabled">No 2FA</option>
            </select>
          </div>
          <button type="submit" className="min-h-11 rounded-xl border border-[#cddcda] px-4 text-sm font-semibold text-[#076550] hover:bg-[#effbf6]">Search</button>
        </form>

        {loading || loadError || users.length === 0 ? (
          <div className="grid min-h-56 place-items-center px-5 py-8 text-center">
            {loading ? <p role="status" className="text-sm text-[#526170]">Loading users…</p> : (
              <div>
                <span className="mx-auto mb-3 grid h-11 w-11 place-items-center rounded-xl bg-[#effbf6] text-[#076550]"><Users size={21} aria-hidden="true" /></span>
                <h2 className="font-semibold text-[#0c163e]">{loadError ? 'Couldn’t load users' : hasFilters ? 'No matching users' : 'No users yet'}</h2>
                <p className="mt-1 text-sm text-[#526170]">
                  {loadError ? 'Try loading the directory again.' : hasFilters ? 'Try another name, email address, or status.' : 'Send an invitation to give someone access.'}
                </p>
                {loadError ? (
                  <button type="button" onClick={() => void fetchUsers()} className="mt-3 text-sm font-semibold text-[#076550] hover:underline">Try again</button>
                ) : hasFilters ? (
                  <button type="button" onClick={() => { setSearch(''); setAppliedSearch(''); setStatusFilter(''); }} className="mt-3 text-sm font-semibold text-[#076550] hover:underline">Clear filters</button>
                ) : (
                  <Link href="/dashboard/invitations" className="mt-3 inline-block text-sm font-semibold text-[#076550] hover:underline">Invite a user</Link>
                )}
              </div>
            )}
          </div>
        ) : (
          <div className="dashboard-scroll-region" role="region" aria-label="User list" tabIndex={0}>
            <table role="table" className="block w-full text-left text-sm md:table md:min-w-[42rem]">
              <thead role="rowgroup" className="sr-only border-b border-[#e6eded] bg-[#f5f9f8] text-xs font-semibold text-[#526170] md:not-sr-only md:table-header-group">
                <tr>
                  <th scope="col" className="px-5 py-3">User</th>
                  <th scope="col" className="px-4 py-3">Role</th>
                  <th scope="col" className="px-4 py-3">2FA</th>
                  <th scope="col" className="px-4 py-3">Allowed Websites</th>
                  <th scope="col" className="px-4 py-3">Status</th>
                  <th scope="col" className="px-4 py-3">Created</th>
                  <th scope="col" className="px-5 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody role="rowgroup" className="block divide-y divide-[#e6eded] md:table-row-group">
                {users.map((user) => {
                  const name = userName(user);
                  const status = userStatus(user);
                  const roles = user.roles?.map((item) => typeof item === 'string' ? item : item.role?.name);
                  const isSuperAdmin = user.isSuperAdmin || roles?.includes('Super Admin');
                  const createdAt = user.createdAt || user.created_at;
                  const avatar = avatarAddress(user.avatarUrl ?? user.avatar_url ?? '');
                  const statusStyle = status === 'ACTIVE' ? 'bg-[#effbf6] text-[#076550]' :
                    status === 'SUSPENDED' ? 'bg-rose-50 text-rose-700' : 'bg-slate-100 text-slate-700';

                  return (
                    <tr key={user.id} role="row" className="grid grid-cols-2 gap-3 p-4 hover:bg-[#f8fbfb] md:table-row md:p-0">
                      <td role="cell" className="col-span-2 md:px-5 md:py-3">
                        <div className="flex items-center gap-3">
                          <UserAvatar key={avatar} email={user.email} url={avatar} />
                          <div className="min-w-0 break-all">
                            <p className="font-semibold text-[#0c163e]">{name || user.email}</p>
                            {name && <p className="text-xs text-[#526170]">{user.email}</p>}
                          </div>
                        </div>
                      </td>
                      <td role="cell" className="min-w-0 text-[#526170] md:px-4 md:py-3">
                        <span aria-hidden="true" className="mb-1 block text-xs font-medium md:hidden">Role</span>
                        {isSuperAdmin ? <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-lg bg-[#eef2fa] px-2 py-1 text-xs font-semibold text-[#25334a]"><Shield size={13} aria-hidden="true" /> Super Admin</span> : roles?.[0] || 'User'}
                      </td>
                      <td role="cell" className="md:px-4 md:py-3">
                        <span aria-hidden="true" className="mb-1 block text-xs font-medium text-[#526170] md:hidden">2FA</span>
                        <div className="flex flex-wrap items-center gap-1">
                          {user.twoFactorEnabled && (
                            <span className="inline-flex items-center rounded-md bg-emerald-50 px-2 py-0.5 text-xs font-semibold text-emerald-700">
                              {user.totpConfiguration?.label || 'TOTP'}
                            </span>
                          )}
                          {user.emailOtpEnabled && (
                            <span className="inline-flex items-center rounded-md bg-indigo-50 px-2 py-0.5 text-xs font-semibold text-indigo-700">
                              Email OTP
                            </span>
                          )}
                          {!user.twoFactorEnabled && !user.emailOtpEnabled && (
                            <span className="text-xs text-slate-400">Off</span>
                          )}
                          {(user.failedLoginAttempts ?? 0) > 0 && (
                            <span className="text-xs font-medium text-amber-700">
                              ({user.failedLoginAttempts} failed)
                            </span>
                          )}
                        </div>
                      </td>
                      <td role="cell" className="md:px-4 md:py-3">
                        <span aria-hidden="true" className="mb-1 block text-xs font-medium text-[#526170] md:hidden">Allowed Websites</span>
                        {isSuperAdmin || roles?.includes('Admin') ? (
                          <span className="inline-flex items-center gap-1 rounded-md bg-emerald-50 px-2 py-0.5 text-xs font-semibold text-emerald-700">All Websites (Admin)</span>
                        ) : user.applications && user.applications.length > 0 ? (
                          <div className="flex flex-wrap items-center gap-1">
                            {user.applications.map((app) => (
                              <span key={app.id} className="inline-flex items-center rounded-md bg-[#effbf6] px-2 py-0.5 text-xs font-medium text-[#076550]">
                                {app.name}
                              </span>
                            ))}
                            <button
                              type="button"
                              onClick={() => setManagingWebsitesUser(user)}
                              className="text-xs font-semibold text-indigo-600 hover:text-indigo-800 ml-1"
                              title="Manage website access"
                            >
                              Edit
                            </button>
                          </div>
                        ) : (
                          <div className="flex items-center gap-1.5">
                            <span className="text-xs text-slate-400">None</span>
                            <button
                              type="button"
                              onClick={() => setManagingWebsitesUser(user)}
                              className="text-xs font-semibold text-indigo-600 hover:text-indigo-800"
                            >
                              + Allow
                            </button>
                          </div>
                        )}
                      </td>
                      <td role="cell" className="md:px-4 md:py-3">
                        <span aria-hidden="true" className="mb-1 block text-xs font-medium text-[#526170] md:hidden">Status</span>
                        <span className={'inline-flex whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-semibold capitalize ' + statusStyle}>{status.toLowerCase()}</span>
                      </td>
                      <td role="cell" className="self-center text-[#526170] md:whitespace-nowrap md:px-4 md:py-3">
                        <span aria-hidden="true" className="mb-1 block text-xs font-medium md:hidden">Created</span>
                        {createdAt ? new Date(createdAt).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '-'}
                      </td>
                      <td role="cell" className="self-center text-right md:px-5 md:py-3">
                        <div className="flex flex-wrap justify-end gap-1 md:inline-flex md:w-max md:flex-nowrap">
                          {(hasPermission('users.update') || hasPermission('users:update')) && <button type="button" onClick={() => setEditingUser(user)} aria-label={'Edit profile for ' + (name || user.email)} title="Edit profile" className={actionClass}><Pencil size={16} aria-hidden="true" /></button>}
                          {(hasPermission('users.update') || hasPermission('users:update')) && <button type="button" onClick={() => setManaging2FAUser(user)} aria-label={'Manage 2FA for ' + (name || user.email)} title="Manage 2FA" className={actionClass}><KeyRound size={16} aria-hidden="true" /></button>}
                          <button type="button" onClick={() => setManagingWebsitesUser(user)} aria-label="Manage allowed websites" title="Manage allowed websites" className={actionClass}><Globe size={16} aria-hidden="true" /></button>
                          {supportsSessionActions && (status === 'ACTIVE' ? (
                            <button type="button" onClick={() => handleSuspend(user.id)} aria-label="Suspend user" title="Suspend user" disabled={isSuperAdmin} className={actionClass}><ShieldAlert size={16} aria-hidden="true" /></button>
                          ) : (
                            <button type="button" onClick={() => handleActivate(user.id)} aria-label="Activate user" title="Activate user" className={actionClass}><CheckCircle size={16} aria-hidden="true" /></button>
                          ))}
                          {supportsSessionActions && <button type="button" onClick={() => handleRevokeSessions(user.id)} aria-label="Revoke active sessions" title="Revoke active sessions" className={actionClass}><Lock size={16} aria-hidden="true" /></button>}
                          {!isSuperAdmin && <button type="button" onClick={() => handleDelete(user.id)} aria-label="Delete user" title="Delete user" className={actionClass + ' hover:bg-rose-50 hover:text-rose-700'}><Trash2 size={16} aria-hidden="true" /></button>}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {editingUser && <ProfileEditor user={editingUser} splitName={!supportsSessionActions} onClose={() => setEditingUser(null)} onSaved={() => {
        if (editingUser.id === signedInUser?.id) void refreshUser();
        setEditingUser(null);
        setActionMessage('Profile updated');
        void fetchUsers();
      }} />}
      {managingWebsitesUser && (
        <WebsiteAccessDialog
          user={managingWebsitesUser}
          onClose={() => setManagingWebsitesUser(null)}
          onUpdated={() => {
            void fetchUsers();
          }}
        />
      )}
      {managing2FAUser && <Manage2FAModal user={managing2FAUser} onClose={() => setManaging2FAUser(null)} onUpdated={() => void fetchUsers()} />}
    </div>
  );
}
