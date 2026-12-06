'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { auth } from '@/lib/auth';
import { ShieldCheck, LogIn, ArrowRight, UserCheck, Shield } from 'lucide-react';

export default function HomePage() {
  const [user, setUser] = useState<any>(null);

  useEffect(() => {
    setUser(auth.getCurrentUser());
  }, []);

  const handleLogin = async () => {
    await auth.login();
  };

  const handleLogout = () => {
    auth.logout();
    setUser(null);
  };

  return (
    <div className="min-h-screen flex flex-col">
      <header className="border-b border-slate-200 bg-white px-8 py-4 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="h-9 w-9 rounded-lg bg-indigo-600 text-white flex items-center justify-center font-bold">
            APP
          </div>
          <div>
            <h1 className="text-sm font-bold text-slate-900">Client Web Application</h1>
            <p className="text-[10px] text-slate-400 font-mono">Client ID: my-website (Public PKCE)</p>
          </div>
        </div>

        <div>
          {user ? (
            <div className="flex items-center gap-3">
              <span className="text-xs font-semibold text-slate-700">{user.email}</span>
              <button
                onClick={handleLogout}
                className="py-1.5 px-3 rounded-lg border border-slate-300 hover:bg-slate-50 text-xs font-medium text-slate-700 transition"
              >
                Sign Out
              </button>
            </div>
          ) : (
            <button
              onClick={handleLogin}
              className="flex items-center gap-1.5 py-1.5 px-4 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-medium transition shadow-sm"
            >
              <LogIn className="h-3.5 w-3.5" />
              Sign In
            </button>
          )}
        </div>
      </header>

      <main className="flex-1 max-w-4xl mx-auto w-full p-8 flex flex-col justify-center">
        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-8 text-center">
          <div className="h-16 w-16 rounded-2xl bg-indigo-50 text-indigo-600 flex items-center justify-center mx-auto mb-4">
            <ShieldCheck className="h-8 w-8" />
          </div>

          <h2 className="text-2xl font-bold text-slate-900 mb-2">Public Client OAuth 2.0 + PKCE Integration</h2>
          <p className="text-sm text-slate-600 max-w-lg mx-auto mb-6 leading-relaxed">
            This client application connects to your LootOps Auth server without needing any client secret. It utilizes standard Authorization Code Flow with PKCE S256.
          </p>

          {user ? (
            <div className="space-y-4 max-w-md mx-auto">
              <div className="p-4 rounded-xl bg-emerald-50 border border-emerald-200 text-left">
                <div className="flex items-center gap-2 mb-2">
                  <UserCheck className="h-5 w-5 text-emerald-600" />
                  <span className="text-xs font-bold text-emerald-800 uppercase">Authenticated Session</span>
                </div>
                <p className="text-xs text-slate-700"><strong>User ID:</strong> <span className="font-mono">{user.sub}</span></p>
                <p className="text-xs text-slate-700"><strong>Email:</strong> {user.email}</p>
                <p className="text-xs text-slate-700"><strong>Roles:</strong> {user.roles?.join(', ') || 'user'}</p>
              </div>

              <Link
                href="/protected"
                className="w-full flex items-center justify-center gap-2 py-2.5 px-4 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-medium text-xs transition"
              >
                Access Protected Route
                <ArrowRight className="h-3.5 w-3.5" />
              </Link>
            </div>
          ) : (
            <div className="flex flex-col sm:flex-row justify-center gap-3">
              <button
                onClick={handleLogin}
                className="flex items-center justify-center gap-2 py-3 px-6 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-semibold text-sm transition shadow-sm"
              >
                <LogIn className="h-4 w-4" />
                Sign In with Central Auth
              </button>
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
