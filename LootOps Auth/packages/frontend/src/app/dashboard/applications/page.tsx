'use client';

import { DashboardDialog } from '../dashboard-dialog';
import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { apiRequest } from '@/lib/api';
import {
  Layers,
  Plus,
  Copy,
  Check,
  ExternalLink,
  Shield,
  Trash2,
  AlertCircle
} from 'lucide-react';

export default function ApplicationsPage() {
  const [applications, setApplications] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [showModal, setShowModal] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Form states
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [clientId, setClientId] = useState('');
  const [redirectUris, setRedirectUris] = useState('');
  const [postLogoutUris, setPostLogoutUris] = useState('');
  const [modalLoading, setModalLoading] = useState(false);
  const [modalError, setModalError] = useState('');

  const fetchApplications = async () => {
    setLoading(true);
    const res = await apiRequest<{ applications: any[] }>('/api/v1/applications');
    if (res.data?.applications) {
      setApplications(res.data.applications);
    }
    setLoading(false);
  };

  useEffect(() => {
    fetchApplications();
  }, []);

  const handleNameChange = (val: string) => {
    setName(val);
    const generatedSlug = val.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
    setSlug(generatedSlug);
    setClientId(generatedSlug);
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setModalLoading(true);
    setModalError('');

    const uris = redirectUris.split(/[\n,]+/).map((u) => u.trim()).filter(Boolean);
    const logoutUris = postLogoutUris.split(/[\n,]+/).map((u) => u.trim()).filter(Boolean);

    if (uris.length === 0) {
      setModalError('At least one redirect URI is required');
      setModalLoading(false);
      return;
    }

    const res = await apiRequest('/api/v1/applications', {
      method: 'POST',
      body: JSON.stringify({
        name,
        slug,
        clientId,
        allowedRedirectUris: uris,
        redirect_uris: uris,
        allowedPostLogoutRedirectUris: logoutUris,
        isPublic: true,
        client_type: 'public',
        registrationMode: 'INVITE_ONLY',
      }),
    });

    if (res.error) {
      setModalError(res.error);
      setModalLoading(false);
      return;
    }

    setShowModal(false);
    setName('');
    setSlug('');
    setClientId('');
    setRedirectUris('');
    setPostLogoutUris('');
    setModalLoading(false);
    fetchApplications();
  };

  const handleDelete = async (id: string, appName: string) => {
    if (!confirm(`Are you sure you want to delete application "${appName}"?`)) return;
    const res = await apiRequest(`/api/v1/applications/${id}`, { method: 'DELETE' });
    if (!res.error) {
      fetchApplications();
    }
  };

  const copyToClipboard = (text: string, id: string) => {
    navigator.clipboard.writeText(text);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 2000);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <h1>Registered Applications</h1>
          <p className="text-sm text-slate-500">
            Connect external web apps using public Client IDs and PKCE authorization code flow
          </p>
        </div>
        <button
          onClick={() => setShowModal(true)}
          className="flex items-center gap-2 py-2 px-4 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-medium text-xs shadow-sm transition"
        >
          <Plus className="h-3.5 w-3.5" />
          Register Application
        </button>
      </div>

      {/* Applications Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        {loading ? (
          <div className="col-span-2 text-center py-10 text-slate-400 text-xs">Loading applications...</div>
        ) : applications.length === 0 ? (
          <div className="col-span-2 text-center py-10 text-slate-400 text-xs">No applications registered yet</div>
        ) : (
          applications.map((app) => (
            <div
              key={app.id}
              className="rounded-xl bg-white border border-slate-200 p-6 shadow-sm flex flex-col justify-between"
            >
              <div>
                <div className="flex items-center justify-between mb-3">
                  <div className="flex items-center gap-2.5">
                    <div className="h-9 w-9 rounded-lg bg-indigo-50 text-indigo-600 flex items-center justify-center font-bold text-sm">
                      <Layers className="h-5 w-5" />
                    </div>
                    <div>
                      <h3 className="font-bold text-slate-900 text-sm">{app.name}</h3>
                      <span className="text-[10px] font-semibold uppercase px-2 py-0.5 rounded bg-emerald-50 text-emerald-600">
                        {app.isPublic ?? app.client_type === 'public' ? 'Public Client (PKCE)' : 'Confidential'}
                      </span>
                    </div>
                  </div>
                  <button
                    onClick={() => handleDelete(app.id, app.name)}
                    className="p-1.5 text-slate-400 hover:text-rose-600 rounded transition"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>

                <div className="space-y-3 mt-4 text-xs">
                  <div>
                    <label className="text-slate-400 font-semibold block mb-1">Public Client ID</label>
                    <div className="flex items-center gap-2 bg-slate-50 px-3 py-2 rounded-lg font-mono text-[11px] text-slate-800 border border-slate-100">
                      <span className="truncate flex-1">{app.clientId || app.client_id}</span>
                      <button
                        onClick={() => copyToClipboard(app.clientId || app.client_id, app.id)}
                        className="text-slate-400 hover:text-indigo-600 transition"
                      >
                        {copiedId === app.id ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
                      </button>
                    </div>
                  </div>

                  <div>
                    <label className="text-slate-400 font-semibold block mb-1">Allowed Redirect URIs</label>
                    <div className="space-y-1">
                      {(app.allowedRedirectUris || app.redirect_uris || []).map((uri: string, idx: number) => (
                        <p key={idx} className="font-mono text-[11px] text-slate-600 truncate">
                          • {uri}
                        </p>
                      ))}
                    </div>
                  </div>
                </div>
              </div>

              <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-4 text-xs text-slate-600">
                <span>Registration: <strong className="text-slate-700">{app.registrationMode || 'INVITE_ONLY'}</strong></span>
                <span>Active Users: <strong className="text-slate-700">{app._count?.memberships ?? app.user_count ?? 0}</strong></span>
                <Link href={`/dashboard/invitations?applicationId=${encodeURIComponent(app.id)}`} className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#effbf6] text-[#076550] font-semibold text-xs border border-[#d5f1e7] hover:bg-[#d5f1e7] transition"><Plus className="h-3.5 w-3.5" /> Invite / Allow User</Link>
              </div>
            </div>
          ))
        )}
      </div>

      {/* Modal: Register Application */}
      {showModal && (
        <DashboardDialog title="Register Client Application" busy={modalLoading} onClose={() => setShowModal(false)}>
          {modalError && (
            <div className="mb-4 p-3 text-xs rounded-lg bg-red-50 text-red-700 flex items-center gap-2">
              <AlertCircle className="h-4 w-4 flex-shrink-0" />
              <span>{modalError}</span>
            </div>
          )}

          <form onSubmit={handleCreate} className="space-y-4 text-xs">
            <div>
              <label className="block font-semibold text-slate-700 mb-1">
                Application Name
              </label>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => handleNameChange(e.target.value)}
                placeholder="e.g. My Dashboard Web"
                className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  Slug
                </label>
                <input
                  type="text"
                  required
                  value={slug}
                  onChange={(e) => setSlug(e.target.value)}
                  placeholder="my-dashboard"
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-slate-900 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>
              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  Public Client ID
                </label>
                <input
                  type="text"
                  required
                  value={clientId}
                  onChange={(e) => setClientId(e.target.value)}
                  placeholder="my-dashboard"
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-slate-900 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>
            </div>

            <div>
              <label className="block font-semibold text-slate-700 mb-1">
                Allowed Redirect URIs (one per line)
              </label>
              <textarea
                rows={3}
                required
                value={redirectUris}
                onChange={(e) => setRedirectUris(e.target.value)}
                placeholder="https://dashboard.example.com/auth/callback"
                className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-slate-900 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
            </div>

            <div>
              <label className="block font-semibold text-slate-700 mb-1">
                Post-Logout Redirect URIs (optional)
              </label>
              <textarea
                rows={2}
                value={postLogoutUris}
                onChange={(e) => setPostLogoutUris(e.target.value)}
                placeholder="https://dashboard.example.com"
                className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-slate-900 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
            </div>

            <div className="p-3 rounded-lg bg-indigo-50/60 text-slate-600 text-[11px] leading-relaxed">
              ℹ️ Public clients use OAuth 2.0 Authorization Code Flow with PKCE (S256). No client secret is required or stored on the frontend.
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowModal(false)}
                className="px-4 py-2 border border-slate-300 rounded-lg text-slate-700 hover:bg-slate-100"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={modalLoading}
                className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg font-medium transition disabled:opacity-50"
              >
                {modalLoading ? 'Registering...' : 'Register Application'}
              </button>
            </div>
          </form>
        </DashboardDialog>
      )}
    </div>
  );
}
