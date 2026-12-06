'use client';

import React, { useState } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { ArrowLeft, ArrowRight, CheckCircle, Mail } from 'lucide-react';
import { apiRequest, STORAGE_AUTH_URL } from '@/lib/api';

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError('');

    const [localRes, storageRes] = await Promise.all([
      apiRequest('/api/v1/auth/forgot-password', {
        method: 'POST',
        body: JSON.stringify({ email }),
      }),
      apiRequest(`${STORAGE_AUTH_URL}/auth/forgot-password`, {
        method: 'POST',
        body: JSON.stringify({ email }),
      }),
    ]);

    setLoading(false);
    if (localRes.error && storageRes.error) {
      setError(localRes.error);
    } else {
      setSubmitted(true);
    }
  };

  return (
    <main className="login-shell flex min-h-dvh items-center justify-center px-4 py-10">
      <section aria-labelledby="recovery-title" className="login-panel w-full max-w-[28rem] rounded-[1.5rem] border border-[#dbe5e5] bg-white p-6 sm:p-9">
        <header className="mb-8 flex flex-col items-center text-center">
          <div className="mb-5 grid h-16 w-16 place-items-center rounded-2xl border border-[#d5f1e7] bg-[#effbf6]">
            <Image src="/icon.svg" alt="" width={36} height={36} priority />
          </div>
          <h1 id="recovery-title" className="text-[2rem] font-semibold leading-tight tracking-tight text-[#0c163e]">Forgot password?</h1>
          {!submitted && <p className="mt-2 text-sm text-[#526170]">Enter your account email to receive a one-time password reset link.</p>}
        </header>

        {submitted ? (
          <div role="status" className="flex items-start gap-3 rounded-xl border border-[#d5f1e7] bg-[#effbf6] p-4">
            <CheckCircle className="mt-0.5 h-5 w-5 shrink-0 text-[#076550]" aria-hidden="true" />
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-[#0c163e]">Check your email</h2>
              <p className="mt-1 break-words text-sm leading-relaxed text-[#526170]">
                If an account exists for <strong>{email}</strong>, you’ll receive a password reset link shortly.
              </p>
            </div>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-5" aria-busy={loading}>
            {error && (
              <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
                {error}
              </div>
            )}
            <div>
              <label htmlFor="recovery-email" className="mb-2 block text-sm font-semibold text-[#25334a]">
                Email address
              </label>
              <div className="relative">
                <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none text-slate-400">
                  <Mail className="h-4 w-4" aria-hidden="true" />
                </div>
                <input
                  id="recovery-email"
                  type="email"
                  autoComplete="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="name@example.com"
                  className="login-input pl-9 pr-3.5"
                />
              </div>
            </div>

            <button
              type="submit"
              disabled={loading}
              className="flex min-h-12 w-full items-center justify-center gap-2.5 rounded-xl bg-[#0c163e] px-4 py-3 text-sm font-semibold text-white transition-colors hover:bg-[#1c2c58] disabled:cursor-not-allowed disabled:opacity-60"
            >
              {loading ? 'Sending…' : 'Send reset link'}
              {!loading && <ArrowRight className="h-4 w-4 text-[#60edb9]" aria-hidden="true" />}
            </button>
          </form>
        )}
        <footer className="mt-7 border-t border-[#e6eded] pt-5 text-center">
          <Link href="/login" className="inline-flex items-center gap-2 text-sm font-medium text-[#076550] hover:underline">
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            Back to sign in
          </Link>
        </footer>
      </section>
    </main>
  );
}
