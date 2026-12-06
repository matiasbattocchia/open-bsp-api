'use client';

import React, { useEffect, useState } from 'react';
import { apiRequest } from '@/lib/api';
import emailDesigns from '../../../../../backend/src/services/default-email-templates.json';
import { Save, CheckCircle, AlertCircle, Eye, Code, RotateCcw, Copy, Check, Sparkles } from 'lucide-react';

interface EmailTemplate {
  type: string;
  key?: string;
  name: string;
  subject: string;
  htmlBody: string;
  html_body?: string;
  textBody: string;
  text_body?: string;
  variables: string[];
}

const DEFAULT_TEMPLATES: Record<string, { name: string; subject: string; htmlBody: string; textBody: string; variables: string[] }> = emailDesigns.templates;
const TEMPLATE_KEYS = Object.keys(DEFAULT_TEMPLATES);

export default function EmailTemplatesPage() {
  const [templates, setTemplates] = useState<Record<string, { subject: string; htmlBody: string; textBody: string }>>({});
  const [selectedType, setSelectedType] = useState('INVITATION');
  const [subject, setSubject] = useState(DEFAULT_TEMPLATES.INVITATION.subject);
  const [htmlBody, setHtmlBody] = useState(DEFAULT_TEMPLATES.INVITATION.htmlBody);
  const [textBody, setTextBody] = useState(DEFAULT_TEMPLATES.INVITATION.textBody);
  const [activeTab, setActiveTab] = useState<'edit' | 'preview'>('edit');
  const [mobilePreview, setMobilePreview] = useState(false);
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');
  const [copiedVar, setCopiedVar] = useState<string | null>(null);

  const fetchTemplates = async () => {
    const res = await apiRequest<{ templates: EmailTemplate[] }>('/api/v1/email/templates');
    if (res.data?.templates && Array.isArray(res.data.templates)) {
      const map: Record<string, { subject: string; htmlBody: string; textBody: string }> = {};
      res.data.templates.forEach((t) => {
        const typeKey = (t.type || t.key || '').toUpperCase();
        if (typeKey) {
          map[typeKey] = {
            subject: t.subject || DEFAULT_TEMPLATES[typeKey]?.subject || '',
            htmlBody: t.htmlBody || t.html_body || DEFAULT_TEMPLATES[typeKey]?.htmlBody || '',
            textBody: t.textBody || t.text_body || DEFAULT_TEMPLATES[typeKey]?.textBody || '',
          };
        }
      });
      setTemplates(map);

      // Load active template
      const current = map[selectedType] || DEFAULT_TEMPLATES[selectedType];
      if (current) {
        setSubject(current.subject);
        setHtmlBody(current.htmlBody);
        setTextBody(current.textBody);
      }
    }
  };

  useEffect(() => {
    fetchTemplates();
  }, []);

  const handleSelectTemplate = (type: string) => {
    setSelectedType(type);
    setStatusMsg('');
    const loaded = templates[type] || DEFAULT_TEMPLATES[type];
    if (loaded) {
      setSubject(loaded.subject);
      setHtmlBody(loaded.htmlBody);
      setTextBody(loaded.textBody);
    }
  };

  const handleResetToDefault = () => {
    const def = DEFAULT_TEMPLATES[selectedType];
    if (def) {
      setSubject(def.subject);
      setHtmlBody(def.htmlBody);
      setTextBody(def.textBody);
      setStatusMsg('Reset to default values. Click "Save Template" to persist changes.');
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setStatusMsg('');

    const res = await apiRequest(`/api/v1/email/templates/${selectedType}`, {
      method: 'PATCH',
      body: JSON.stringify({ subject, htmlBody, textBody }),
    });

    setSaving(false);
    if (res.error) {
      // Fallback try PUT if PATCH fails
      const putRes = await apiRequest(`/api/v1/email/templates/${selectedType}`, {
        method: 'PUT',
        body: JSON.stringify({ subject, htmlBody, textBody }),
      });
      if (putRes.error) {
        setStatusMsg(`Error: ${putRes.error}`);
      } else {
        setStatusMsg('Template saved successfully!');
        setTemplates((prev) => ({
          ...prev,
          [selectedType]: { subject, htmlBody, textBody },
        }));
      }
    } else {
      setStatusMsg('Template saved successfully!');
      setTemplates((prev) => ({
        ...prev,
        [selectedType]: { subject, htmlBody, textBody },
      }));
    }
  };

  const copyVariable = (varName: string) => {
    const token = `{{${varName}}}`;
    navigator.clipboard.writeText(token);
    setCopiedVar(varName);
    setTimeout(() => setCopiedVar(null), 1500);
  };

  const samples: Record<string, string> = {
    appName: 'LootOps Auth',
    roleName: 'Developer',
    invitationUrl: 'https://auth.subhanh.com/accept-invitation?token=sample',
    resetUrl: 'https://auth.subhanh.com/reset-password?token=sample',
    verifyUrl: 'https://auth.subhanh.com/verify-email?token=sample',
    expiresAt: 'Nov 25, 2026 at 18:30 UTC',
    changedAt: 'Nov 18, 2026 at 18:30 UTC',
    loginTime: 'Nov 18, 2026 at 18:30 UTC',
    ipAddress: '192.0.2.42',
    userAgent: 'Chrome on Windows',
    reason: 'Contact your administrator to review account access.',
  };
  const preview = (field: string) => field.replace(/{{\s*([A-Za-z][A-Za-z0-9_]*)\s*}}/g,
    (token, key: string) => Object.hasOwn(samples, key) ? samples[key] : token);

  const currentVariables = DEFAULT_TEMPLATES[selectedType]?.variables || ['appName'];

  return (
    <div className="space-y-6">
      {/* Header */}
      <div>
        <h1>Email Notification Templates</h1>
        <p className="text-sm text-slate-500">
          Edit account and security emails. Use variables like {'{{appName}}'}.
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-4 gap-6">
        {/* Template Selector Sidebar */}
        <div className="rounded-xl bg-white border border-slate-200 p-3 shadow-sm space-y-1 h-fit">
          <div className="px-3 py-2 text-[10px] font-bold uppercase tracking-wider text-slate-400">
            Available Templates
          </div>
          {TEMPLATE_KEYS.map((type) => {
            const isSelected = selectedType === type;
            const item = DEFAULT_TEMPLATES[type];
            return (
              <button
                key={type}
                type="button"
                onClick={() => handleSelectTemplate(type)}
                aria-pressed={isSelected}
                className={`w-full text-left px-3 py-2.5 rounded-lg text-xs font-medium transition flex items-center justify-between gap-2 ${
                  isSelected
                    ? 'bg-indigo-600 text-white font-semibold shadow-sm'
                    : 'text-slate-600 hover:bg-slate-100'
                }`}
              >
                <span>{item?.name || type.replace(/_/g, ' ')}</span>
                <span className={`text-[10px] uppercase font-mono px-1.5 py-0.5 rounded ${
                  isSelected ? 'bg-indigo-500 text-white' : 'bg-slate-100 text-slate-400'
                }`}>
                  {type.split('_')[0]}
                </span>
              </button>
            );
          })}
        </div>

        {/* Template Editor & Preview */}
        <div className="min-w-0 lg:col-span-3 rounded-xl bg-white border border-slate-200 p-4 sm:p-6 shadow-sm space-y-5">
          {/* Header & Mode Switcher */}
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between pb-4 border-b border-slate-100 gap-3">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base font-bold text-slate-900">
                  {DEFAULT_TEMPLATES[selectedType]?.name || selectedType}
                </h2>
                <span className="font-mono text-[11px] px-2 py-0.5 rounded bg-slate-100 text-slate-500">
                  {selectedType}
                </span>
              </div>
              <p className="text-xs text-slate-500 mt-0.5">Customize the email subject, HTML layout, and plain-text fallback</p>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <div className="inline-flex rounded-lg p-0.5 bg-slate-100 text-xs font-medium">
                <button
                  type="button"
                  onClick={() => setActiveTab('edit')}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md transition ${
                    activeTab === 'edit'
                      ? 'bg-white text-slate-900 shadow-sm font-semibold'
                      : 'text-slate-500 hover:text-slate-900'
                  }`}
                >
                  <Code className="h-3.5 w-3.5" />
                  <span>Editor</span>
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab('preview')}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md transition ${
                    activeTab === 'preview'
                      ? 'bg-white text-slate-900 shadow-sm font-semibold'
                      : 'text-slate-500 hover:text-slate-900'
                  }`}
                >
                  <Eye className="h-3.5 w-3.5" />
                  <span>Live Preview</span>
                </button>
              </div>

              <button
                type="button"
                onClick={handleResetToDefault}
                title="Reset to default template"
                className="p-2 text-slate-400 hover:text-slate-700 border border-slate-200 rounded-lg hover:bg-slate-50 transition"
              >
                <RotateCcw className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {statusMsg && (
            <div className={`p-3 rounded-lg text-xs flex items-center gap-2 ${
              statusMsg.startsWith('Error')
                ? 'bg-red-50 text-red-700'
                : 'bg-emerald-50 text-emerald-700'
            }`}>
              {statusMsg.startsWith('Error') ? <AlertCircle className="h-4 w-4 shrink-0" /> : <CheckCircle className="h-4 w-4 shrink-0" />}
              <span>{statusMsg}</span>
            </div>
          )}

          {/* Variables Badge Toolbar */}
          <div className="p-3 rounded-lg bg-slate-50 border border-slate-200">
            <div className="flex items-center gap-1.5 mb-2 text-[11px] font-semibold text-slate-600">
              <Sparkles className="h-3.5 w-3.5 text-indigo-500" />
              <span>Supported Template Variables (click to copy):</span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {currentVariables.map((v) => (
                <button
                  key={v}
                  type="button"
                  onClick={() => copyVariable(v)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-white border border-slate-300 font-mono text-[11px] text-slate-700 hover:border-indigo-500 hover:text-indigo-600 transition"
                >
                  {copiedVar === v ? (
                    <>
                      <Check className="h-3 w-3 text-emerald-500" />
                      <span className="text-emerald-600 font-semibold">{`{{${v}}}`}</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-2.5 w-2.5 text-slate-400" />
                      <span>{`{{${v}}}`}</span>
                    </>
                  )}
                </button>
              ))}
            </div>
          </div>

          <form onSubmit={handleSave} className="space-y-4 text-xs">
            {/* Subject Line */}
            <div>
              <label className="block font-semibold text-slate-700 mb-1.5">
                Subject Line
              </label>
              <input
                type="text"
                required
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                placeholder="e.g. You have been invited to join {{appName}}"
                className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
            </div>

            {/* Content Tabs */}
            {activeTab === 'edit' ? (
              <div className="space-y-4">
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="block font-semibold text-slate-700">
                      HTML Content
                    </label>
                    <span className="text-[10px] text-slate-400 font-mono">Accepts HTML tags & CSS</span>
                  </div>
                  <textarea
                    rows={12}
                    required
                    value={htmlBody}
                    onChange={(e) => setHtmlBody(e.target.value)}
                    className="w-full px-3 py-2.5 rounded-lg border border-slate-300 bg-white text-slate-900 font-mono text-[11px] leading-relaxed focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  />
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="block font-semibold text-slate-700">
                      Plain Text Fallback
                    </label>
                    <span className="text-[10px] text-slate-400">Delivered to text-only email clients</span>
                  </div>
                  <textarea
                    rows={5}
                    required
                    value={textBody}
                    onChange={(e) => setTextBody(e.target.value)}
                    className="w-full px-3 py-2.5 rounded-lg border border-slate-300 bg-white text-slate-900 font-mono text-[11px] leading-relaxed focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  />
                </div>
              </div>
            ) : (
              <div className="space-y-4">
                <div>
                  <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="font-semibold text-slate-700">Email preview</p>
                      <p className="mt-1 break-words text-slate-600">Subject: {preview(subject)}</p>
                    </div>
                    <label className="inline-flex min-h-9 items-center gap-2 rounded-lg border border-slate-200 px-2.5 font-medium text-slate-700">
                      <input type="checkbox" checked={mobilePreview} onChange={(event) => setMobilePreview(event.target.checked)} className="accent-[#076550]" />
                      Phone width
                    </label>
                  </div>
                  <iframe
                    title="Rendered email preview"
                    sandbox=""
                    srcDoc={`<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'"><style>body{margin:0;background:#f1f6f5}</style></head><body>${preview(htmlBody)}</body></html>`}
                    className={`mx-auto block h-[34rem] w-full rounded-xl border border-[#dbe5e5] bg-[#f1f6f5] ${mobilePreview ? 'max-w-[360px]' : ''}`}
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1.5">
                    Plain Text Preview
                  </label>
                  <pre className="p-4 rounded-lg border border-slate-200 bg-slate-50 text-slate-800 font-mono text-xs whitespace-pre-wrap break-words">
                    {preview(textBody)}
                  </pre>
                </div>
              </div>
            )}

            {/* Save Action */}
            <div className="pt-3 flex items-center justify-end gap-3 border-t border-slate-100">
              <button
                type="submit"
                disabled={saving}
                className="inline-flex items-center gap-2 py-2.5 px-6 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-medium transition disabled:opacity-50 shadow-sm"
              >
                <Save className="h-4 w-4" />
                <span>{saving ? 'Saving Template...' : 'Save Template'}</span>
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
