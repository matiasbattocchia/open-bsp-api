'use client';

import { DashboardDialog } from '../dashboard-dialog';
import React, { useEffect, useState } from 'react';
import { apiRequest } from '@/lib/api';
import {
  Send,
  Mail,
  Copy,
  RotateCcw,
  XCircle,
  Check,
  Plus,
  Users,
  AlertCircle
} from 'lucide-react';

export default function InvitationsPage() {
  const [invitations, setInvitations] = useState<any[]>([]);
  const [applications, setApplications] = useState<any[]>([]);
  const [roles, setRoles] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);

  // Modal form states
  const [showModal, setShowModal] = useState(false);
  const [isBulk, setIsBulk] = useState(false);
  const [email, setEmail] = useState('');
  const [bulkEmails, setBulkEmails] = useState('');
  const [applicationId, setApplicationId] = useState('');
  const [roleId, setRoleId] = useState('');
  const [expiresInDays, setExpiresInDays] = useState(7);
  const [modalLoading, setModalLoading] = useState(false);
  const [modalError, setModalError] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [shareLink, setShareLink] = useState('');
  const [copyError, setCopyError] = useState(false);

  const fetchData = async (requestedApplication?: string | null) => {
    setLoading(true);
    const [invRes, appRes, roleRes] = await Promise.all([
      apiRequest<{ invitations: any[] }>('/api/v1/invitations'),
      apiRequest<{ applications: any[] }>('/api/v1/applications'),
      apiRequest<{ roles: any[] }>('/api/v1/roles'),
    ]);

    if (invRes.data?.invitations) setInvitations(invRes.data.invitations);
    if (appRes.data?.applications) {
      setApplications(appRes.data.applications);
      if (requestedApplication && appRes.data.applications.some((app) => app.id === requestedApplication)) {
        setApplicationId(requestedApplication);
        setShowModal(true);
      } else if (appRes.data.applications.length > 0 && !applicationId) {
        setApplicationId(appRes.data.applications[0].id);
      }
    }
    if (roleRes.data?.roles) {
      const choices = roleRes.data.roles.filter((role) => role.name !== 'Super Admin' && role.slug !== 'super_admin');
      setRoles(choices);
      if (!roleId) {
        const defaultRole = choices.find((role) => role.slug === 'user' || role.name === 'Member' || role.name === 'User');
        setRoleId(defaultRole?.id ?? '');
      }
    }
    setLoading(false);
  };

  useEffect(() => {
    void fetchData(new URLSearchParams(window.location.search).get('applicationId'));
  }, []);

  const handleCreateInvitation = async (e: React.FormEvent) => {
    e.preventDefault();
    setModalLoading(true);
    setModalError('');
    setShareLink('');
    setCopyError(false);

    if (isBulk) {
      const emailList = bulkEmails
        .split(/[\n,]+/)
        .map((e) => e.trim())
        .filter(Boolean);

      if (emailList.length === 0) {
        setModalError('Enter at least one valid email address');
        setModalLoading(false);
        return;
      }

      const res = await apiRequest('/api/v1/invitations/bulk', {
        method: 'POST',
        body: JSON.stringify({
          emails: emailList,
          applicationId,
          roleId,
          expiresInDays: Number(expiresInDays),
        }),
      });

      if (res.error) {
        setModalError(res.error);
        setModalLoading(false);
        return;
      }
    } else {
      const res = await apiRequest<{ invitation?: { token?: string; invite_url?: string } }>('/api/v1/invitations', {
        method: 'POST',
        body: JSON.stringify({
          email,
          applicationId,
          roleId,
          expiresInDays: Number(expiresInDays),
        }),
      });

      if (res.error) {
        setModalError(res.error);
        setModalLoading(false);
        return;
      }
      const invitation = res.data?.invitation;
      if (invitation?.invite_url) setShareLink(invitation.invite_url);
      else if (invitation?.token) setShareLink(`${window.location.origin}/accept-invitation?token=${encodeURIComponent(invitation.token)}`);
    }

    setShowModal(false);
    setEmail('');
    setBulkEmails('');
    setModalLoading(false);
    fetchData();
  };

  const handleResend = async (id: string) => {
    const res = await apiRequest(`/api/v1/invitations/${id}/resend`, { method: 'POST' });
    if (!res.error) {
      fetchData();
    }
  };

  const handleRevoke = async (id: string) => {
    if (!confirm('Are you sure you want to revoke this invitation?')) return;
    const res = await apiRequest(`/api/v1/invitations/${id}`, { method: 'DELETE' });
    if (!res.error) {
      fetchData();
    }
  };

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(shareLink);
      setCopiedId(shareLink);
      setCopyError(false);
    } catch {
      setCopyError(true);
    }
  };

  return (
    <div className="space-y-6">
      {/* Top Banner */}
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <h1>Invitations</h1>
          <p className="text-sm text-slate-500">
            Invite-only onboarding with single-use cryptographic invitation tokens
          </p>
        </div>
        <button
          onClick={() => setShowModal(true)}
          className="flex items-center gap-2 py-2 px-4 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-medium text-xs shadow-sm transition"
        >
          <Plus className="h-3.5 w-3.5" />
          Send New Invitation
        </button>
      </div>

      {shareLink && (
        <section aria-label="Share invitation link" className="space-y-3 rounded-xl border border-[#d5f1e7] bg-[#effbf6] p-4">
          <p className="text-sm font-semibold text-[#0c163e]">Invitation link ready</p>
          <div className="flex flex-wrap gap-2">
            <input aria-label="Invitation link" readOnly value={shareLink} onFocus={(event) => event.currentTarget.select()} className="min-w-0 flex-1 rounded-lg border border-[#bfcdcf] bg-white px-3 py-2 text-sm" />
            <button type="button" onClick={() => void copyLink()} className="min-h-11 rounded-lg bg-[#0c163e] px-4 text-sm font-semibold text-white">{copiedId === shareLink ? 'Copied' : 'Copy link'}</button>
          </div>
          {copyError && <p role="status" className="text-sm text-[#526170]">Select the link to copy it manually.</p>}
        </section>
      )}

      {/* Invitations Table */}
      <div className="rounded-xl bg-white border border-slate-200 shadow-sm overflow-hidden">
        <div className="dashboard-scroll-region" role="region" aria-label="Invitations" tabIndex={0}>
          <table className="w-full min-w-[36rem] text-left text-xs">
            <thead className="bg-slate-50 border-b border-slate-100 text-slate-500 uppercase font-semibold">
              <tr>
                <th className="py-3 px-6">Invitee</th>
                <th className="py-3 px-4">Application</th>
                <th className="py-3 px-4">Role</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-4">Expires</th>
                <th className="py-3 px-6 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td colSpan={6} className="py-10 text-center text-slate-400">Loading invitations...</td>
                </tr>
              ) : invitations.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-10 text-center text-slate-400">No invitations found</td>
                </tr>
              ) : (
                invitations.map((inv) => (
                  <tr key={inv.id} className="hover:bg-slate-50/50 transition">
                    <td className="py-3.5 px-6 font-semibold text-slate-900">
                      {inv.email}
                    </td>
                    <td className="py-3.5 px-4 text-slate-600">
                      {inv.application?.name || inv.application_name || 'N/A'}
                    </td>
                    <td className="py-3.5 px-4 text-slate-600 font-medium">
                      {inv.role?.name || inv.role_name || 'User'}
                    </td>
                    <td className="py-3.5 px-4">
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                          (inv.status === 'PENDING' || inv.status === 'pending')
                            ? 'bg-amber-100 text-amber-700'
                            : (inv.status === 'ACCEPTED' || inv.status === 'accepted')
                            ? 'bg-emerald-100 text-emerald-700'
                            : 'bg-slate-100 text-slate-700'
                        }`}
                      >
                        {inv.status?.toUpperCase()}
                      </span>
                    </td>
                    <td className="py-3.5 px-4 text-slate-400">
                      {new Date(inv.expiresAt || inv.expires_at || Date.now()).toLocaleDateString([], {
                        month: 'short',
                        day: 'numeric',
                        year: 'numeric',
                      })}
                    </td>
                    <td className="py-3.5 px-6 text-right">
                      <div className="flex items-center justify-end gap-2">
                        {inv.status?.toUpperCase() === 'PENDING' && (
                          <>
                            <button
                              onClick={() => handleResend(inv.id)}
                              title="Resend email"
                              className="p-1.5 text-slate-400 hover:text-indigo-600 rounded transition"
                            >
                              <RotateCcw className="h-3.5 w-3.5" />
                            </button>
                            <button
                              onClick={() => handleRevoke(inv.id)}
                              title="Revoke invitation"
                              className="p-1.5 text-slate-400 hover:text-rose-600 rounded transition"
                            >
                              <XCircle className="h-3.5 w-3.5" />
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Modal: Send Invitation */}
      {showModal && (
        <DashboardDialog title="Dispatch Invitation" busy={modalLoading} onClose={() => setShowModal(false)}>
          <div className="flex gap-2 p-1 bg-slate-100 rounded-lg mb-4 text-xs font-medium">
            <button
              type="button"
              onClick={() => setIsBulk(false)}
              className={`flex-1 py-1.5 rounded-md transition ${!isBulk ? 'bg-white shadow-sm text-indigo-600' : 'text-slate-500'}`}
            >
              Single Recipient
            </button>
            <button
              type="button"
              onClick={() => setIsBulk(true)}
              className={`flex-1 py-1.5 rounded-md transition ${isBulk ? 'bg-white shadow-sm text-indigo-600' : 'text-slate-500'}`}
            >
              Bulk Upload
            </button>
          </div>

          {modalError && (
            <div className="mb-4 p-3 text-xs rounded-lg bg-red-50 text-red-700 flex items-center gap-2">
              <AlertCircle className="h-4 w-4 flex-shrink-0" />
              <span>{modalError}</span>
            </div>
          )}

          <form onSubmit={handleCreateInvitation} className="space-y-4 text-xs">
            {!isBulk ? (
              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  Email Address
                </label>
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="colleague@example.com"
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>
            ) : (
              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  Email Addresses (comma or newline separated)
                </label>
                <textarea
                  rows={4}
                  required
                  value={bulkEmails}
                  onChange={(e) => setBulkEmails(e.target.value)}
                  placeholder="alice@example.com&#10;bob@example.com"
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  Target Application
                </label>
                <select
                  value={applicationId}
                  required
                  onChange={(e) => setApplicationId(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                >
                  {applications.map((app) => (
                    <option key={app.id} value={app.id}>{app.name}</option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  Assigned Role
                </label>
                <select
                  value={roleId}
                  required
                  onChange={(e) => setRoleId(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                >
                  <option value="" disabled>Choose a role</option>
                  {roles.map((r) => (
                    <option key={r.id} value={r.id}>{r.name}</option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <label className="block font-semibold text-slate-700 mb-1">
                Validity Period (Days)
              </label>
              <input
                type="number"
                min={1}
                max={30}
                value={expiresInDays}
                onChange={(e) => setExpiresInDays(Number(e.target.value))}
                className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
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
                {modalLoading ? 'Sending...' : 'Send Invitation'}
              </button>
            </div>
          </form>
        </DashboardDialog>
      )}
    </div>
  );
}
