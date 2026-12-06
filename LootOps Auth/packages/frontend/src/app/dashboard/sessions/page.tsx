'use client';

import { useEffect, useState } from 'react';
import { Clock, RefreshCw } from 'lucide-react';
import { apiRequest } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';

interface Session {
  id: string;
  email?: string;
  user?: { email: string };
  ipAddress?: string | null;
  ip_address?: string | null;
  createdAt?: string;
  created_at?: string;
  expiresAt?: string;
  expires_at?: string;
}

function sessionDate(value?: string) {
  return value ? new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—';
}

export default function SessionsPage() {
  const { hasPermission, refreshUser } = useAuth();
  const canRevoke = hasPermission('sessions.revoke') || hasPermission('sessions:revoke');
  const [sessions, setSessions] = useState<Session[]>([]);
  const [loading, setLoading] = useState(true);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  const load = async () => {
    setLoading(true);
    setError('');
    const result = await apiRequest<{ sessions: Session[] }>('/api/v1/sessions');
    if (result.data?.sessions) setSessions(result.data.sessions);
    else setError(result.error || 'Could not load sessions.');
    setLoading(false);
  };

  useEffect(() => { void load(); }, []);

  const revoke = async (session: Session) => {
    if (!window.confirm('Revoke this sign-in session?')) return;
    setRevoking(session.id);
    setError('');
    setMessage('');
    const result = await apiRequest('/api/v1/sessions/' + encodeURIComponent(session.id), { method: 'DELETE' });
    if (result.error) {
      setError(result.error);
    } else {
      setSessions((previous) => previous.filter((item) => item.id !== session.id));
      setMessage('Session revoked.');
      void refreshUser();
    }
    setRevoking(null);
  };

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1>Active sessions</h1>
          <p className="mt-1 text-sm text-[#526170]">View active sign-in sessions and when they expire.</p>
        </div>
        <button type="button" onClick={() => void load()} disabled={loading || Boolean(revoking)}
          className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-[#cddcda] bg-white px-4 text-sm font-semibold text-[#076550] hover:bg-[#effbf6] disabled:opacity-50">
          <RefreshCw size={16} aria-hidden="true" /> Refresh
        </button>
      </header>

      {error && <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-700">{error}</p>}
      {message && <p role="status" className="rounded-xl border border-[#d5f1e7] bg-[#effbf6] p-4 text-sm text-[#076550]">{message}</p>}

      <section aria-label="Active session list" aria-busy={loading} className="overflow-hidden rounded-2xl border border-[#dbe5e5] bg-white">
        {loading ? <p role="status" className="p-8 text-center text-sm text-[#526170]">Loading sessions…</p> : sessions.length ? (
          <ul className="divide-y divide-[#e6eded]">
            {sessions.map((session) => (
              <li key={session.id} className="grid gap-4 p-4 sm:p-5 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_auto] lg:items-center">
                <div className="flex min-w-0 items-start gap-3">
                  <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-[#effbf6] text-[#076550]"><Clock size={18} aria-hidden="true" /></span>
                  <div>
                    <p className="text-sm font-semibold text-[#0c163e]">{session.email || session.user?.email || 'Unknown user'}</p>
                    <p className="mt-1 text-xs text-[#526170]">{session.ipAddress || session.ip_address || 'IP address unavailable'}</p>
                  </div>
                </div>
                <dl className="space-y-1 text-xs text-[#526170]">
                  <div className="flex flex-wrap gap-x-2"><dt className="font-semibold">Started</dt><dd>{sessionDate(session.createdAt || session.created_at)}</dd></div>
                  <div className="flex flex-wrap gap-x-2"><dt className="font-semibold">Expires</dt><dd>{sessionDate(session.expiresAt || session.expires_at)}</dd></div>
                </dl>
                {canRevoke && <button type="button" onClick={() => void revoke(session)} disabled={Boolean(revoking)}
                  className="min-h-11 justify-self-start rounded-xl border border-rose-200 px-3 text-sm font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-50">
                  {revoking === session.id ? 'Revoking…' : 'Revoke session'}
                </button>}
              </li>
            ))}
          </ul>
        ) : !error && <p className="p-8 text-center text-sm text-[#526170]">No active sessions.</p>}
      </section>
    </div>
  );
}
