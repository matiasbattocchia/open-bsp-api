'use client';

import React, { Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { UserCheck, Lock, User, AlertCircle, CheckCircle } from 'lucide-react';
import { apiRequest } from '@/lib/api';

function AcceptInvitationContent() {
  const searchParams = useSearchParams();
  const token = searchParams.get('token');

  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState(false);

  const [invitationData, setInvitationData] = useState<{
    email: string;
    application: { name: string; description?: string };
    role: { name: string; description?: string };
  } | null>(null);

  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');

  useEffect(() => {
    if (!token) {
      setError('Invitation token is missing from the link');
      setLoading(false);
      return;
    }

    const validateToken = async () => {
      const res = await apiRequest<{ invitation: any }>(`/api/v1/auth/invitation/validate?token=${encodeURIComponent(token)}`);
      if (res.error) {
        setError(res.error);
      } else if (res.data?.invitation) {
        setInvitationData(res.data.invitation);
      }
      setLoading(false);
    };

    validateToken();
  }, [token]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    if (password.length < 8) {
      setError('Password must be at least 8 characters long');
      return;
    }

    if (password !== confirmPassword) {
      setError('Passwords do not match');
      return;
    }

    setSubmitting(true);
    const res = await apiRequest('/api/v1/auth/invitation/accept', {
      method: 'POST',
      body: JSON.stringify({ token, password, name }),
    });

    if (res.error) {
      setError(res.error);
      setSubmitting(false);
      return;
    }

    setSuccess(true);
  };

  if (loading) {
    return (
      <div className="text-center">
        <div className="inline-block animate-spin rounded-full h-8 w-8 border-4 border-indigo-600 border-t-transparent"></div>
        <p className="mt-3 text-sm text-slate-500">Validating invitation token...</p>
      </div>
    );
  }

  if (error && !invitationData) {
    return (
      <div className="auth-panel border border-red-200 p-8 text-center">
        <div className="h-12 w-12 rounded-full bg-red-100 text-red-600 flex items-center justify-center mx-auto mb-4">
          <AlertCircle className="h-6 w-6" />
        </div>
        <h2 className="text-xl font-bold text-slate-900 mb-2">Invitation Invalid</h2>
        <p className="text-sm text-slate-600 mb-6">{error}</p>
        <a
          href="/login"
          className="inline-block py-2.5 px-5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-medium text-sm transition"
        >
          Return to Login
        </a>
      </div>
    );
  }

  if (success) {
    return (
      <div className="auth-panel border border-emerald-200 p-8 text-center">
        <div className="h-12 w-12 rounded-full bg-emerald-100 text-emerald-600 flex items-center justify-center mx-auto mb-4">
          <CheckCircle className="h-6 w-6" />
        </div>
        <h2 className="text-xl font-bold text-slate-900 mb-2">Invitation accepted</h2>
        <p className="text-sm text-slate-600 mb-2">
          You now have access to {invitationData?.application.name ?? 'the website'}.
        </p>
        <p className="text-sm text-slate-500">Return to the website and sign in with your account email.</p>
      </div>
    );
  }

  return (
    <div className="auth-panel border border-slate-200 p-8">
      <div className="flex flex-col items-center mb-6 text-center">
        <div className="brand-mark mb-5">
          <UserCheck className="h-7 w-7" />
        </div>
        <h1 className="text-3xl font-semibold tracking-tight text-slate-900">Accept Invitation</h1>
        <p className="text-sm text-slate-500 mt-1">
          Complete your profile to join {invitationData?.application.name}
        </p>
      </div>

      <div className="mb-6 p-4 rounded-lg bg-indigo-50/50 border border-indigo-100 text-sm">
        <div className="flex justify-between py-1">
          <span className="text-slate-500">Application:</span>
          <span className="font-semibold text-slate-900">{invitationData?.application.name}</span>
        </div>
        <div className="flex justify-between py-1">
          <span className="text-slate-500">Assigned Role:</span>
          <span className="font-semibold text-indigo-600">{invitationData?.role.name}</span>
        </div>
        <div className="flex justify-between py-1">
          <span className="text-slate-500">Email:</span>
          <span className="font-medium text-slate-700">{invitationData?.email}</span>
        </div>
      </div>

      {error && (
        <div className="mb-4 flex items-start gap-2.5 p-3 text-sm rounded-lg bg-red-50 border border-red-200 text-red-700">
          <AlertCircle className="h-4 w-4 flex-shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label className="block text-sm font-medium text-slate-600 mb-1.5">
            Full Name
          </label>
          <div className="relative">
            <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none text-slate-400">
              <User className="h-4 w-4" />
            </div>
            <input
              type="text"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Jane Doe"
              className="w-full pl-9 pr-3.5 py-2.5 text-sm rounded-lg border border-slate-300 bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500"
            />
          </div>
        </div>

        <div>
          <label className="block text-sm font-medium text-slate-600 mb-1.5">
            Password (at least 8 characters)
          </label>
          <div className="relative">
            <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none text-slate-400">
              <Lock className="h-4 w-4" />
            </div>
            <input
              type="password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
              className="w-full pl-9 pr-3.5 py-2.5 text-sm rounded-lg border border-slate-300 bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500"
            />
          </div>
        </div>

        <div>
          <label className="block text-sm font-medium text-slate-600 mb-1.5">
            Confirm Password
          </label>
          <div className="relative">
            <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none text-slate-400">
              <Lock className="h-4 w-4" />
            </div>
            <input
              type="password"
              required
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              placeholder="••••••••"
              className="w-full pl-9 pr-3.5 py-2.5 text-sm rounded-lg border border-slate-300 bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500"
            />
          </div>
        </div>

        <button
          type="submit"
          disabled={submitting}
          className="w-full py-2.5 px-4 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-medium text-sm transition shadow-sm disabled:opacity-50 mt-2"
        >
          {submitting ? 'Creating Account...' : 'Complete Registration'}
        </button>
      </form>
    </div>
  );
}

export default function AcceptInvitationPage() {
  return (
    <div className="auth-shell">
      <Suspense fallback={<div className="text-slate-500">Loading invitation...</div>}>
        <AcceptInvitationContent />
      </Suspense>
    </div>
  );
}
