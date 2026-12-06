'use client';

import React from 'react';
import { AlertOctagon, ArrowLeft } from 'lucide-react';
import Link from 'next/link';

export default function AccountSuspendedPage() {
  return (
    <div className="auth-shell">
      <div className="auth-panel border border-red-200 p-8 text-center">
        <div className="h-14 w-14 rounded-2xl bg-rose-100 text-rose-600 flex items-center justify-center mx-auto mb-4">
          <AlertOctagon className="h-8 w-8" />
        </div>
        <h1 className="text-xl font-bold text-slate-900 mb-2">Account Suspended</h1>
        <p className="text-sm text-slate-600 mb-6 leading-relaxed">
          Your account has been suspended by an administrator. All active sessions have been terminated. Please contact support.
        </p>
        <Link
          href="/login"
          className="inline-flex items-center gap-2 py-2.5 px-5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-medium text-xs transition"
        >
          <ArrowLeft className="h-4 w-4" />
          Return to Login
        </Link>
      </div>
    </div>
  );
}
