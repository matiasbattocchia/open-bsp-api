'use client';

import React, { useEffect, useState } from 'react';
import { apiRequest } from '@/lib/api';
import { Mail, Send, CheckCircle2, AlertCircle, RefreshCw, Lock, Server, ShieldCheck, Terminal, Check } from 'lucide-react';

interface EmailConfig {
  emailApiUrl?: string;
  hasApiKey?: boolean;
  provider?: string;
  host?: string;
  port?: number;
  secure?: boolean;
  user?: string;
  from?: string;
  fromName?: string;
  fromEmail?: string;
  hasPassword?: boolean;
  isEnvManaged?: boolean;
}

interface DeliveryLog {
  id: string;
  recipient: string;
  subject: string;
  template?: string;
  templateType?: string;
  status: string;
  error?: string | null;
  createdAt?: string;
  created_at?: string;
}

export default function EmailSettingsPage() {
  const [config, setConfig] = useState<EmailConfig | null>(null);
  const [deliveries, setDeliveries] = useState<DeliveryLog[]>([]);
  const [loading, setLoading] = useState(true);
  const [copiedEnv, setCopiedEnv] = useState(false);

  // Test email states
  const [testEmail, setTestEmail] = useState('');
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ success?: boolean; message?: string } | null>(null);

  const fetchData = async () => {
    setLoading(true);
    const [cfgRes, delRes] = await Promise.all([
      apiRequest<{ config?: EmailConfig; settings?: EmailConfig }>('/api/v1/email/config'),
      apiRequest<{ deliveries?: DeliveryLog[]; logs?: DeliveryLog[] }>('/api/v1/email/deliveries'),
    ]);

    const cfg = cfgRes.data?.config || cfgRes.data?.settings;
    if (cfg) {
      setConfig(cfg);
    }

    const logs = delRes.data?.deliveries || delRes.data?.logs;
    if (logs) {
      setDeliveries(logs);
    }
    setLoading(false);
  };

  useEffect(() => {
    fetchData();
  }, []);

  const handleSendTest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!testEmail) return;

    setTesting(true);
    setTestResult(null);

    const res = await apiRequest<{ success?: boolean; message?: string }>('/api/v1/email/test', {
      method: 'POST',
      body: JSON.stringify({ targetEmail: testEmail }),
    });

    setTesting(false);
    if (res.error) {
      setTestResult({ success: false, message: res.error });
    } else {
      setTestResult({ success: true, message: res.data?.message || 'Test email dispatched successfully' });
      fetchData();
    }
  };

  const apiEndpoint = config?.emailApiUrl || 'https://mail.subhanh.com/api/v1/emails/send';
  const isKeySet = Boolean(config?.hasApiKey || config?.hasPassword);

  const envSample = `# Email API Environment Variables (.env)
EMAIL_API_URL=${apiEndpoint}
EMAIL_API_KEY=your_api_key`;

  const copyEnvSample = () => {
    navigator.clipboard.writeText(envSample);
    setCopiedEnv(true);
    setTimeout(() => setCopiedEnv(false), 2000);
  };

  return (
    <div className="space-y-8">
      {/* Page Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1>Email API Configuration</h1>
          <p className="text-sm text-slate-500">
            Managed strictly via environment variables (<code className="font-mono text-xs bg-slate-100 px-1 py-0.5 rounded">.env</code>) for zero-touch security and configuration as code.
          </p>
        </div>
        <button
          onClick={fetchData}
          disabled={loading}
          className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition disabled:opacity-50 self-start sm:self-auto"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin text-indigo-600' : ''}`} />
          Reload from .env
        </button>
      </div>

      {/* Security Banner: Strictly Managed in .env */}
      <div className="rounded-xl border border-indigo-200 bg-indigo-50/70 p-4 sm:p-5 flex items-start gap-4">
        <div className="p-2.5 rounded-lg bg-indigo-600 text-white shrink-0 mt-0.5">
          <ShieldCheck className="h-5 w-5" />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-sm font-bold text-slate-900">Environment Variable Controlled Configuration</h2>
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-100 text-emerald-800">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
              Active from .env
            </span>
          </div>
          <p className="text-xs text-slate-600 mt-1 leading-relaxed">
            All email API delivery parameters are managed exclusively via your root <code className="font-mono text-[11px] px-1 bg-white/60 rounded">.env</code> file. Web-based form edits are disabled by design to eliminate credential drift and prevent accidental database overrides.
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
        {/* Read-Only SMTP Configuration Details */}
        <div className="lg:col-span-2 rounded-xl bg-white border border-slate-200 p-6 shadow-sm space-y-6">
          <div className="flex items-center justify-between pb-4 border-b border-slate-100">
            <div className="flex items-center gap-2.5">
              <div className="p-2 rounded-lg bg-indigo-50 text-indigo-600">
                <Server className="h-4 w-4" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-slate-900">Active HTTP Email API Parameters</h3>
                <p className="text-[11px] text-slate-500">Loaded directly into runtime from application environment</p>
              </div>
            </div>
            <div className="flex items-center gap-1.5 text-xs font-medium text-slate-500 bg-slate-100 px-2.5 py-1 rounded-full">
              <Lock className="h-3 w-3 text-slate-400" />
              <span>Read-Only (.env)</span>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs">
            <div className="sm:col-span-2 p-3.5 rounded-lg border border-slate-200 bg-slate-50/60">
              <div className="flex items-center justify-between mb-1">
                <span className="font-semibold text-slate-600 uppercase tracking-wider text-[10px]">Email API Endpoint</span>
                <span className="font-mono text-[10px] text-slate-400">EMAIL_API_URL</span>
              </div>
              <div className="font-mono text-sm font-semibold text-slate-900 truncate">
                {apiEndpoint}
              </div>
            </div>

            <div className="p-3.5 rounded-lg border border-slate-200 bg-slate-50/60">
              <div className="flex items-center justify-between mb-1">
                <span className="font-semibold text-slate-600 uppercase tracking-wider text-[10px]">Method</span>
                <span className="font-mono text-[10px] text-slate-400">HTTPS POST</span>
              </div>
              <div className="font-mono text-sm font-semibold text-slate-900">
                Bearer JSON
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
            <div className="p-3.5 rounded-lg border border-slate-200 bg-slate-50/60">
              <div className="flex items-center justify-between mb-1">
                <span className="font-semibold text-slate-600 uppercase tracking-wider text-[10px]">Delivery Provider</span>
                <span className="font-mono text-[10px] text-slate-400">Provider</span>
              </div>
              <div className="font-mono text-sm font-semibold text-slate-900 truncate">
                {config?.provider === 'http_api' ? 'HTTP Email API' : 'HTTP Email API'}
              </div>
            </div>

            <div className="p-3.5 rounded-lg border border-slate-200 bg-slate-50/60">
              <div className="flex items-center justify-between mb-1">
                <span className="font-semibold text-slate-600 uppercase tracking-wider text-[10px]">API Key / Secret</span>
                <span className="font-mono text-[10px] text-slate-400">EMAIL_API_KEY</span>
              </div>
              <div className="flex items-center justify-between mt-0.5">
                <span className="font-mono text-sm text-slate-500 tracking-widest">••••••••••••••••</span>
                {isKeySet ? (
                  <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-600">
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    Set in .env
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-amber-600">
                    <AlertCircle className="h-3.5 w-3.5" />
                    Not Set
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* Quick .env Reference Card */}
          <div className="rounded-lg border border-slate-200 bg-slate-900 text-slate-100 p-4 font-mono text-xs">
            <div className="flex items-center justify-between pb-2 mb-3 border-b border-slate-800">
              <div className="flex items-center gap-2 text-slate-400">
                <Terminal className="h-3.5 w-3.5 text-indigo-400" />
                <span className="text-[11px] font-semibold uppercase tracking-wider">Root .env Configuration</span>
              </div>
              <button
                type="button"
                onClick={copyEnvSample}
                className="inline-flex items-center gap-1 px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 text-[11px] transition"
              >
                {copiedEnv ? (
                  <>
                    <Check className="h-3 w-3 text-emerald-400" />
                    <span>Copied!</span>
                  </>
                ) : (
                  <>
                    <span>Copy Snippet</span>
                  </>
                )}
              </button>
            </div>
            <pre className="text-[11px] text-indigo-300 leading-relaxed overflow-x-auto whitespace-pre">
              {envSample}
            </pre>
          </div>
        </div>

        {/* Test Email Panel */}
        <div className="rounded-xl bg-white border border-slate-200 p-6 shadow-sm flex flex-col justify-between">
          <div>
            <div className="flex items-center gap-2 mb-4 pb-3 border-b border-slate-100">
              <Send className="h-5 w-5 text-indigo-600" />
              <h2 className="text-sm font-bold text-slate-900">Transmit Test Email</h2>
            </div>
            <p className="text-xs text-slate-500 mb-4 leading-relaxed">
              Verify your Gmail SMTP connection, authentication credentials, and TLS handshake loaded from <code className="font-mono text-[10px] bg-slate-100 px-1 py-0.5 rounded">.env</code>.
            </p>

            <form onSubmit={handleSendTest} className="space-y-4 text-xs">
              <div>
                <label className="block font-semibold text-slate-700 mb-1.5">
                  Recipient Email
                </label>
                <div className="relative">
                  <Mail className="absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
                  <input
                    type="email"
                    required
                    value={testEmail}
                    onChange={(e) => setTestEmail(e.target.value)}
                    placeholder="name@example.com"
                    className="w-full pl-9 pr-3 py-2 rounded-lg border border-slate-300 bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={testing || !testEmail}
                className="w-full py-2.5 px-4 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-medium transition disabled:opacity-50 flex items-center justify-center gap-2 shadow-sm"
              >
                {testing ? (
                  <>
                    <RefreshCw className="h-4 w-4 animate-spin" />
                    <span>Verifying Relay...</span>
                  </>
                ) : (
                  <>
                    <Send className="h-3.5 w-3.5" />
                    <span>Transmit Test Email</span>
                  </>
                )}
              </button>
            </form>

            {testResult && (
              <div className={`mt-4 p-3 rounded-lg text-xs flex items-start gap-2 ${
                testResult.success ? 'bg-emerald-50 text-emerald-800' : 'bg-red-50 text-red-800'
              }`}>
                {testResult.success ? <CheckCircle2 className="h-4 w-4 mt-0.5 flex-shrink-0" /> : <AlertCircle className="h-4 w-4 mt-0.5 flex-shrink-0" />}
                <span className="break-all">{testResult.message}</span>
              </div>
            )}
          </div>

          <div className="mt-6 pt-4 border-t border-slate-100 text-[11px] text-slate-400 flex items-center justify-between">
            <span>Provider Engine:</span>
            <strong className="text-slate-600">Environment (.env)</strong>
          </div>
        </div>
      </div>

      {/* Delivery Logs */}
      <div className="rounded-xl bg-white border border-slate-200 shadow-sm overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-100 flex justify-between items-center">
          <div>
            <h2 className="text-sm font-bold text-slate-900">Recent Email Deliveries</h2>
            <p className="text-[11px] text-slate-500">Live dispatch log of invitations, verifications, and test messages</p>
          </div>
          <button
            onClick={fetchData}
            title="Refresh logs"
            className="p-1.5 text-slate-400 hover:text-indigo-600 rounded transition"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
        </div>
        <div className="dashboard-scroll-region" role="region" aria-label="Email delivery history" tabIndex={0}>
          <table className="w-full min-w-[36rem] text-left text-xs">
            <thead className="bg-slate-50 border-b border-slate-100 text-slate-500 uppercase font-semibold">
              <tr>
                <th className="py-3 px-6">Recipient</th>
                <th className="py-3 px-4">Subject</th>
                <th className="py-3 px-4">Template</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-6 text-right">Timestamp</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {deliveries.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-8 text-center text-slate-400">
                    No emails dispatched yet. Send a test email above to verify relay connectivity.
                  </td>
                </tr>
              ) : (
                deliveries.map((d) => (
                  <tr key={d.id} className="hover:bg-slate-50/50">
                    <td className="py-3 px-6 font-semibold text-slate-900">{d.recipient}</td>
                    <td className="py-3 px-4 text-slate-600">{d.subject}</td>
                    <td className="py-3 px-4 font-mono text-[10px] text-slate-400">{d.templateType || d.template || 'default'}</td>
                    <td className="py-3 px-4">
                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                        d.status === 'SENT' || d.status === 'delivered'
                          ? 'bg-emerald-100 text-emerald-700'
                          : 'bg-red-100 text-red-700'
                      }`}>
                        {d.status}
                      </span>
                    </td>
                    <td className="py-3 px-6 text-right text-slate-400 font-mono text-[11px]">
                      {d.createdAt || d.created_at ? new Date(d.createdAt || d.created_at!).toLocaleString() : 'N/A'}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
