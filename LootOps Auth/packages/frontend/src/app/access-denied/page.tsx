'use client';

import React, { Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import { ShieldX, ArrowLeft } from 'lucide-react';
import Link from 'next/link';

function AccessDeniedContent() {
  const searchParams = useSearchParams();
  const app = searchParams.get('app') || 'this application';

  return (
    <div className="auth-panel border border-red-200 p-8 text-center">
      <div className="h-14 w-14 rounded-2xl bg-rose-100 text-rose-600 flex items-center justify-center mx-auto mb-4">
        <ShieldX className="h-8 w-8" />
      </div>
      <h1 className="text-xl font-bold text-slate-900 mb-2">Access Denied</h1>
      <p className="text-sm text-slate-600 mb-6 leading-relaxed">
        Your account is not authorized to access <strong>{app}</strong>. In invite-only mode, an administrator must explicitly grant you membership.
      </p>
      <Link
        href="/login"
        className="inline-flex items-center gap-2 py-2.5 px-5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-medium text-xs transition"
      >
        <ArrowLeft className="h-4 w-4" />
        Return to Login
      </Link>
    </div>
  );
}

export default function AccessDeniedPage() {
  return (
    <div className="auth-shell">
      <Suspense fallback={<div className="text-slate-500">Loading...</div>}>
        <AccessDeniedContent />
      </Suspense>
    </div>
  );
}
