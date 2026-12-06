'use client';

import React, { Suspense, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { auth } from '@/lib/auth';
import { ShieldCheck, AlertCircle } from 'lucide-react';

function CallbackContent() {
  const router = useRouter();
  const [error, setError] = useState('');

  useEffect(() => {
    const processCallback = async () => {
      try {
        const { user } = await auth.handleCallback();
        console.log('Successfully completed PKCE token exchange for user:', user);
        router.push('/protected');
      } catch (err: unknown) {
        console.error('Callback error:', err);
        setError(err instanceof Error ? err.message : 'Authentication callback failed');
      }
    };

    processCallback();
  }, [router]);

  if (error) {
    return (
      <div className="w-full max-w-md bg-white rounded-xl shadow-lg border border-red-200 p-8 text-center">
        <div className="h-12 w-12 rounded-full bg-red-100 text-red-600 flex items-center justify-center mx-auto mb-4">
          <AlertCircle className="h-6 w-6" />
        </div>
        <h2 className="text-lg font-bold text-slate-900 mb-2">OAuth Authorization Error</h2>
        <p className="text-xs text-slate-600 mb-6">{error}</p>
        <a
          href="/"
          className="inline-block py-2 px-4 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-medium text-xs transition"
        >
          Return to App
        </a>
      </div>
    );
  }

  return (
    <div className="text-center">
      <div className="inline-block animate-spin rounded-full h-8 w-8 border-4 border-indigo-600 border-t-transparent"></div>
      <p className="mt-3 text-xs text-slate-500 font-medium">
        Completing secure PKCE token exchange...
      </p>
    </div>
  );
}

export default function CallbackPage() {
  return (
    <div className="min-h-screen flex items-center justify-center p-4 bg-slate-50">
      <Suspense fallback={<div className="text-slate-500">Processing authorization...</div>}>
        <CallbackContent />
      </Suspense>
    </div>
  );
}
