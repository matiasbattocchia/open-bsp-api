'use client';

import React, { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { ShieldCheck, CheckCircle, AlertCircle, Loader2 } from 'lucide-react';
import { apiRequest } from '@/lib/api';

function VerifyEmailContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const token = searchParams.get('token');

  const [status, setStatus] = useState<'loading' | 'success' | 'error'>(token ? 'loading' : 'error');
  const [error, setError] = useState(token ? '' : 'Missing verification token from URL');
  const [verifiedEmail, setVerifiedEmail] = useState<string | null>(null);

  useEffect(() => {
    if (!token) return;

    let cancelled = false;

    const verify = async () => {
      const res = await apiRequest<{ success?: boolean; email?: string }>('/api/v1/auth/verify-email', {
        method: 'POST',
        body: JSON.stringify({ token }),
      });

      if (cancelled) return;

      if (res.error) {
        setStatus('error');
        setError(res.error);
      } else {
        setStatus('success');
        setVerifiedEmail(res.data?.email ?? null);
        setTimeout(() => {
          router.push('/login');
        }, 2500);
      }
    };

    void verify();

    return () => {
      cancelled = true;
    };
  }, [token, router]);

  return (
    <div className="auth-panel border border-slate-200 p-8">
      <div className="flex flex-col items-center mb-6 text-center">
        <div className="brand-mark mb-5">
          <ShieldCheck className="h-7 w-7" />
        </div>
        <h1 className="text-3xl font-semibold tracking-tight text-slate-900">Email Verification</h1>
      </div>

      {status === 'loading' && (
        <div className="text-center py-4">
          <Loader2 className="h-10 w-10 text-indigo-600 animate-spin mx-auto mb-4" />
          <p className="text-sm text-slate-600">Verifying your email address...</p>
        </div>
      )}

      {status === 'success' && (
        <div className="text-center py-4 space-y-4">
          <div className="h-12 w-12 rounded-full bg-emerald-100 text-emerald-600 flex items-center justify-center mx-auto">
            <CheckCircle className="h-6 w-6" />
          </div>
          <div>
            <h2 className="text-lg font-semibold text-slate-900 mb-1">Email Verified</h2>
            <p className="text-sm text-slate-600">
              {verifiedEmail ? `${verifiedEmail} has been verified.` : 'Your email has been verified.'} Redirecting to login...
            </p>
          </div>
          <Link
            href="/login"
            className="inline-block w-full py-2.5 px-4 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-medium text-sm transition shadow-sm"
          >
            Continue to Sign In
          </Link>
        </div>
      )}

      {status === 'error' && (
        <div className="space-y-4">
          <div className="flex items-start gap-2 p-3 text-sm rounded-lg bg-red-50 border border-red-200 text-red-700">
            <AlertCircle className="h-4 w-4 mt-0.5 flex-shrink-0" />
            <span>{error}</span>
          </div>
          <Link
            href="/login"
            className="block text-center w-full py-2.5 px-4 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-medium text-sm transition shadow-sm"
          >
            Back to Sign In
          </Link>
        </div>
      )}
    </div>
  );
}

export default function VerifyEmailPage() {
  return (
    <div className="auth-shell">
      <Suspense fallback={<div className="text-slate-500">Verifying email...</div>}>
        <VerifyEmailContent />
      </Suspense>
    </div>
  );
}
