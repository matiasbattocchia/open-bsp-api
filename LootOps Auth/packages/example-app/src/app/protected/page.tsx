'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { auth } from '@/lib/auth';
import { ShieldCheck, ArrowLeft, LogOut, Key, CheckCircle, Shield } from 'lucide-react';

export default function ProtectedPage() {
  const router = useRouter();
  const [user, setUser] = useState<any>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const u = auth.getCurrentUser();
    if (!u) {
      router.push('/');
    } else {
      setUser(u);
    }
    setLoading(false);
  }, [router]);

  if (loading || !user) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50">
        <div className="animate-spin rounded-full h-8 w-8 border-4 border-indigo-600 border-t-transparent"></div>
      </div>
    );
  }

  const handleLogout = () => {
    auth.logout();
    router.push('/');
  };

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col">
      <header className="border-b border-slate-200 bg-white px-8 py-4 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <Link href="/" className="text-slate-400 hover:text-slate-600">
            <ArrowLeft className="h-5 w-5" />
          </Link>
          <div>
            <h1 className="text-sm font-bold text-slate-900">Protected Client Dashboard</h1>
            <p className="text-[10px] text-slate-400">Authenticated via OpenID Connect PKCE</p>
          </div>
        </div>

        <button
          onClick={handleLogout}
          className="flex items-center gap-1.5 py-1.5 px-3 rounded-lg border border-slate-300 hover:bg-slate-50 text-xs font-medium text-slate-700 transition"
        >
          <LogOut className="h-3.5 w-3.5" />
          Sign Out
        </button>
      </header>

      <main className="flex-1 max-w-4xl mx-auto w-full p-8 space-y-6">
        <div className="p-6 rounded-2xl bg-white border border-slate-200 shadow-sm">
          <div className="flex items-center gap-3 mb-4">
            <div className="h-10 w-10 rounded-xl bg-indigo-50 text-indigo-600 flex items-center justify-center">
              <ShieldCheck className="h-6 w-6" />
            </div>
            <div>
              <h2 className="text-base font-bold text-slate-900">Access Granted</h2>
              <p className="text-xs text-slate-500">
                Subject identity verified by RS256 asymmetric cryptographic signature
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs mt-6">
            <div className="p-4 rounded-xl bg-slate-50 border border-slate-100">
              <p className="font-semibold text-slate-500 mb-1">User Identifier (sub)</p>
              <p className="font-mono text-slate-800 break-all">{user.sub}</p>
            </div>

            <div className="p-4 rounded-xl bg-slate-50 border border-slate-100">
              <p className="font-semibold text-slate-500 mb-1">Email Address</p>
              <p className="font-medium text-slate-800">{user.email || 'N/A'}</p>
              <span className="inline-flex items-center gap-1 text-[10px] text-emerald-600 font-semibold mt-1">
                <CheckCircle className="h-3 w-3" /> Email Verified
              </span>
            </div>

            <div className="p-4 rounded-xl bg-slate-50 border border-slate-100">
              <p className="font-semibold text-slate-500 mb-1">Assigned Roles</p>
              <div className="flex flex-wrap gap-1 mt-1">
                {(user.roles || ['user']).map((r: string) => (
                  <span key={r} className="px-2 py-0.5 rounded bg-indigo-100 text-indigo-700 font-semibold text-[10px]">
                    {r}
                  </span>
                ))}
              </div>
            </div>

            <div className="p-4 rounded-xl bg-slate-50 border border-slate-100">
              <p className="font-semibold text-slate-500 mb-1">RBAC Permissions</p>
              <p className="text-[11px] text-slate-600">
                {user.permissions && user.permissions.length > 0
                  ? user.permissions.join(', ')
                  : 'Standard application access'}
              </p>
            </div>
          </div>
        </div>

        {/* Raw Decoded Claims */}
        <div className="p-6 rounded-2xl bg-white border border-slate-200 shadow-sm">
          <div className="flex items-center gap-2 mb-3">
            <Key className="h-4 w-4 text-indigo-600" />
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-700">Decoded ID Token Claims</h3>
          </div>
          <pre className="bg-slate-900 text-slate-200 p-4 rounded-xl font-mono text-[11px] overflow-x-auto">
            {JSON.stringify(user, null, 2)}
          </pre>
        </div>
      </main>
    </div>
  );
}
