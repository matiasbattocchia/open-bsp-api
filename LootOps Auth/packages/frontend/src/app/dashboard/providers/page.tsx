'use client';

import React, { useEffect, useState } from 'react';
import { apiRequest } from '@/lib/api';
import { Key, Github, Save, CheckCircle, AlertCircle, Copy, Check, ExternalLink } from 'lucide-react';

export default function ProvidersPage() {
  const [config, setConfig] = useState<any>(null);
  const [loading, setLoading] = useState(true);

  // Google form states
  const [googleEnabled, setGoogleEnabled] = useState(false);
  const [googleClientId, setGoogleClientId] = useState('');
  const [googleClientSecret, setGoogleClientSecret] = useState('');

  // GitHub form states
  const [githubEnabled, setGithubEnabled] = useState(false);
  const [githubClientId, setGithubClientId] = useState('');
  const [githubClientSecret, setGithubClientSecret] = useState('');

  const [savingGoogle, setSavingGoogle] = useState(false);
  const [savingGithub, setSavingGithub] = useState(false);
  const [message, setMessage] = useState('');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const fetchConfig = async () => {
    setLoading(true);
    const res = await apiRequest<{ google: any; github: any }>('/api/v1/providers/config');
    if (res.data) {
      setConfig(res.data);
      setGoogleEnabled(Boolean(res.data.google?.enabled));
      setGoogleClientId(res.data.google?.clientId || '');

      setGithubEnabled(Boolean(res.data.github?.enabled));
      setGithubClientId(res.data.github?.clientId || '');
    }
    setLoading(false);
  };

  useEffect(() => {
    fetchConfig();
  }, []);

  const handleSaveGoogle = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingGoogle(true);
    setMessage('');

    const res = await apiRequest('/api/v1/providers/config', {
      method: 'POST',
      body: JSON.stringify({
        provider: 'google',
        enabled: googleEnabled,
        clientId: googleClientId,
        clientSecret: googleClientSecret || undefined,
      }),
    });

    setSavingGoogle(false);
    if (res.error) {
      setMessage(`Google Error: ${res.error}`);
    } else {
      setMessage('Google OAuth configuration updated!');
      setGoogleClientSecret('');
      fetchConfig();
    }
  };

  const handleSaveGithub = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingGithub(true);
    setMessage('');

    const res = await apiRequest('/api/v1/providers/config', {
      method: 'POST',
      body: JSON.stringify({
        provider: 'github',
        enabled: githubEnabled,
        clientId: githubClientId,
        clientSecret: githubClientSecret || undefined,
      }),
    });

    setSavingGithub(false);
    if (res.error) {
      setMessage(`GitHub Error: ${res.error}`);
    } else {
      setMessage('GitHub OAuth configuration updated!');
      setGithubClientSecret('');
      fetchConfig();
    }
  };

  const copyUri = (uri: string, key: string) => {
    navigator.clipboard.writeText(uri);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 2000);
  };

  if (loading) {
    return (
      <div className="flex justify-center items-center py-20">
        <div className="animate-spin rounded-full h-8 w-8 border-4 border-indigo-600 border-t-transparent"></div>
      </div>
    );
  }

  return (
    <div className="space-y-6 max-w-4xl">
      <div>
        <h1>OAuth Providers</h1>
        <p className="text-sm text-slate-500">
          Enable or disable social login buttons on the login page and configure credentials
        </p>
      </div>

      {message && (
        <div className={`p-3 text-xs rounded-lg flex items-center gap-2 ${
          message.includes('Error') ? 'bg-red-50 text-red-700' : 'bg-emerald-50 text-emerald-700'
        }`}>
          {message.includes('Error') ? <AlertCircle className="h-4 w-4" /> : <CheckCircle className="h-4 w-4" />}
          <span>{message}</span>
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        {/* Google OAuth Card */}
        <div className="rounded-xl bg-white border border-slate-200 p-6 shadow-sm flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between pb-4 border-b border-slate-100 mb-4">
              <div className="flex items-center gap-3">
                <svg className="h-6 w-6" viewBox="0 0 24 24">
                  <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/>
                  <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/>
                  <path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"/>
                  <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"/>
                </svg>
                <div>
                  <h3 className="font-bold text-sm text-slate-900">Google OAuth</h3>
                  <p className="text-[11px] text-slate-400">OpenID Connect authentication</p>
                </div>
              </div>

              <label className="relative inline-flex items-center cursor-pointer">
                <input
                  type="checkbox"
                  checked={googleEnabled}
                  onChange={(e) => setGoogleEnabled(e.target.checked)}
                  className="sr-only peer"
                />
                <div className="w-9 h-5 bg-slate-200 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-indigo-600"></div>
              </label>
            </div>

            <form onSubmit={handleSaveGoogle} className="space-y-4 text-xs">
              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  Google Client ID
                </label>
                <input
                  type="text"
                  value={googleClientId}
                  onChange={(e) => setGoogleClientId(e.target.value)}
                  placeholder="e.g. 123456...apps.googleusercontent.com"
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-slate-900 font-mono text-[11px] focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  Google Client Secret
                </label>
                <input
                  type="password"
                  value={googleClientSecret}
                  onChange={(e) => setGoogleClientSecret(e.target.value)}
                  placeholder={config?.google?.hasSecret ? '•••••••••••• (Leave blank to keep)' : 'GOCSPX-...'}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-slate-900 font-mono text-[11px] focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  Authorized Redirect URI
                </label>
                <div className="flex items-center gap-2 bg-slate-50 p-2 rounded border border-slate-200 text-[10px] font-mono break-all text-slate-600">
                  <span className="flex-1">{config?.google?.redirectUri}</span>
                  <button
                    type="button"
                    onClick={() => copyUri(config?.google?.redirectUri, 'google')}
                    className="text-slate-400 hover:text-indigo-600"
                  >
                    {copiedKey === 'google' ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
                  </button>
                </div>
              </div>

              <button
                type="submit"
                disabled={savingGoogle}
                className="w-full flex items-center justify-center gap-2 py-2 px-4 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-medium transition disabled:opacity-50 mt-2"
              >
                <Save className="h-3.5 w-3.5" />
                {savingGoogle ? 'Saving...' : 'Save Google Settings'}
              </button>
            </form>
          </div>
        </div>

        {/* GitHub OAuth Card */}
        <div className="rounded-xl bg-white border border-slate-200 p-6 shadow-sm flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between pb-4 border-b border-slate-100 mb-4">
              <div className="flex items-center gap-3">
                <Github className="h-6 w-6 text-slate-900" />
                <div>
                  <h3 className="font-bold text-sm text-slate-900">GitHub OAuth</h3>
                  <p className="text-[11px] text-slate-400">Developer account authentication</p>
                </div>
              </div>

              <label className="relative inline-flex items-center cursor-pointer">
                <input
                  type="checkbox"
                  checked={githubEnabled}
                  onChange={(e) => setGithubEnabled(e.target.checked)}
                  className="sr-only peer"
                />
                <div className="w-9 h-5 bg-slate-200 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-indigo-600"></div>
              </label>
            </div>

            <form onSubmit={handleSaveGithub} className="space-y-4 text-xs">
              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  GitHub Client ID
                </label>
                <input
                  type="text"
                  value={githubClientId}
                  onChange={(e) => setGithubClientId(e.target.value)}
                  placeholder="e.g. Ov23li..."
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-slate-900 font-mono text-[11px] focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  GitHub Client Secret
                </label>
                <input
                  type="password"
                  value={githubClientSecret}
                  onChange={(e) => setGithubClientSecret(e.target.value)}
                  placeholder={config?.github?.hasSecret ? '•••••••••••• (Leave blank to keep)' : 'Enter Client Secret'}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-slate-900 font-mono text-[11px] focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">
                  Authorized Callback URL
                </label>
                <div className="flex items-center gap-2 bg-slate-50 p-2 rounded border border-slate-200 text-[10px] font-mono break-all text-slate-600">
                  <span className="flex-1">{config?.github?.redirectUri}</span>
                  <button
                    type="button"
                    onClick={() => copyUri(config?.github?.redirectUri, 'github')}
                    className="text-slate-400 hover:text-indigo-600"
                  >
                    {copiedKey === 'github' ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
                  </button>
                </div>
              </div>

              <button
                type="submit"
                disabled={savingGithub}
                className="w-full flex items-center justify-center gap-2 py-2 px-4 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-medium transition disabled:opacity-50 mt-2"
              >
                <Save className="h-3.5 w-3.5" />
                {savingGithub ? 'Saving...' : 'Save GitHub Settings'}
              </button>
            </form>
          </div>
        </div>
      </div>
    </div>
  );
}
