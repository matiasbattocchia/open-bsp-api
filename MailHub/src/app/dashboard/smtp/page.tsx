"use client";

import React, { useEffect, useState } from "react";
import {
  Server,
  Plus,
  CheckCircle2,
  AlertCircle,
  Send,
  Trash2,
  Star,
  PlugZap,
  Edit3,
} from "lucide-react";
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  Input,
  Label,
  Modal,
  Select,
} from "@/components/ui/primitives";
import { useToast } from "@/components/providers";

interface SmtpAccount {
  id: string;
  name: string;
  provider: "gmail" | "google_workspace" | "outlook" | "custom";
  email: string;
  host: string;
  port: number;
  username: string;
  senderName: string;
  senderEmail: string;
  secure: boolean;
  requireTls: boolean;
  isDefault: boolean;
  isActive: boolean;
  isFromEnv: boolean;
  status: string;
  lastTestedAt: string | null;
  lastError: string | null;
  dailyLimit: number;
  usedToday?: number;
  fallbackAccountId: string | null;
}

const providerLabels: Record<SmtpAccount["provider"], string> = {
  gmail: "Gmail",
  google_workspace: "Google Workspace",
  outlook: "Outlook",
  custom: "Custom SMTP",
};

const PRESETS = {
  gmail: { host: "smtp.gmail.com", port: 587, secure: false, requireTls: true },
  google_workspace: { host: "smtp.gmail.com", port: 587, secure: false, requireTls: true },
  outlook: { host: "smtp.office365.com", port: 587, secure: false, requireTls: true },
  custom: { host: "", port: 587, secure: false, requireTls: true },
};

const emptyForm = {
  name: "",
  provider: "gmail" as "gmail" | "google_workspace" | "outlook" | "custom",
  email: "",
  host: "smtp.gmail.com",
  port: 587,
  username: "",
  password: "",
  senderName: "Mailhub",
  senderEmail: "",
  secure: false,
  requireTls: true,
  isDefault: false,
  dailyLimit: 480,
  fallbackAccountId: "",
};

export default function SmtpAccountsPage() {
  const { toast } = useToast();
  const [accounts, setAccounts] = useState<SmtpAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState(emptyForm);
  const [saving, setSaving] = useState(false);

  const [testingId, setTestingId] = useState<string | null>(null);
  const [testEmailModal, setTestEmailModal] = useState<SmtpAccount | null>(null);
  const [testRecipient, setTestRecipient] = useState("");
  const [sendingTest, setSendingTest] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<SmtpAccount | null>(null);
  const [deleting, setDeleting] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/dashboard/smtp");
      if (res.status === 401) {
        window.location.href = "/login";
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setAccounts(data.accounts || []);
      } else {
        toast({
          title: "Failed to load SMTP accounts",
          description: data.error || `HTTP ${res.status}`,
          variant: "error",
        });
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const openCreate = () => {
    setEditingId(null);
    setForm(emptyForm);
    setModalOpen(true);
  };

  const openEdit = (acc: SmtpAccount) => {
    setEditingId(acc.id);
    setForm({
      name: acc.name,
      provider: acc.provider,
      email: acc.email,
      host: acc.host,
      port: acc.port,
      username: acc.username,
      password: "",
      senderName: acc.senderName,
      senderEmail: acc.senderEmail,
      secure: acc.secure,
      requireTls: acc.requireTls,
      isDefault: acc.isDefault,
      dailyLimit: acc.dailyLimit,
      fallbackAccountId: acc.fallbackAccountId || "",
    });
    setModalOpen(true);
  };

  const handleProviderChange = (provider: "gmail" | "google_workspace" | "outlook" | "custom") => {
    const preset = PRESETS[provider];
    setForm((prev) => ({
      ...prev,
      provider,
      host: preset.host || prev.host,
      port: preset.port,
      secure: preset.secure,
      requireTls: preset.requireTls,
    }));
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const url = editingId ? `/api/dashboard/smtp/${editingId}` : "/api/dashboard/smtp";
      const method = editingId ? "PATCH" : "POST";
      const payload: Record<string, unknown> = {
        ...form,
        fallbackAccountId: form.fallbackAccountId || null,
      };
      if (editingId && !form.password) {
        delete payload.password;
      }

      const res = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        toast({ title: "Error saving SMTP account", description: data.error, variant: "error" });
        return;
      }
      toast({
        title: editingId ? "SMTP account updated" : "SMTP account added",
        variant: "success",
      });
      setModalOpen(false);
      load();
    } finally {
      setSaving(false);
    }
  };

  const handleVerify = async (acc: SmtpAccount) => {
    setTestingId(acc.id);
    try {
      const res = await fetch(`/api/dashboard/smtp/${acc.id}/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "verify" }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        toast({ title: "SMTP connection verified", description: acc.host, variant: "success" });
      } else {
        toast({ title: "Connection failed", description: data.error, variant: "error" });
      }
      load();
    } finally {
      setTestingId(null);
    }
  };

  const handleSendTest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!testEmailModal) return;
    setSendingTest(true);
    try {
      const res = await fetch(`/api/dashboard/smtp/${testEmailModal.id}/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "send_test", to: testRecipient }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        toast({
          title: "Test email accepted by SMTP",
          description: `Message ID: ${data.messageId || "N/A"}`,
          variant: "success",
        });
        setTestEmailModal(null);
        setTestRecipient("");
      } else {
        toast({ title: "Failed to send test email", description: data.error, variant: "error" });
      }
      load();
    } finally {
      setSendingTest(false);
    }
  };

  const handleSetDefault = async (acc: SmtpAccount) => {
    await fetch(`/api/dashboard/smtp/${acc.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ isDefault: true }),
    });
    toast({ title: `${acc.name} set as default`, variant: "success" });
    load();
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await fetch(`/api/dashboard/smtp/${deleteTarget.id}`, { method: "DELETE" });
      toast({ title: "SMTP account deleted", variant: "success" });
      setDeleteTarget(null);
      load();
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">SMTP Accounts</h1>
          <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
            Connect Gmail, Google Workspace, Outlook, or custom SMTP servers. Credentials are AES-256-GCM encrypted.
          </p>
        </div>
        <Button onClick={openCreate}>
          <Plus className="w-4 h-4" />
          Add SMTP Account
        </Button>
      </div>

      {!loading && accounts.length === 0 ? (
        <EmptyState
          icon={Server}
          title="No SMTP accounts configured"
          description="Add a Gmail, Outlook, or custom SMTP server to start sending emails via Mailhub."
          action={<Button onClick={openCreate}>Add SMTP Account</Button>}
        />
      ) : (
        <div className="grid gap-4">
          {accounts.map((acc) => {
            const usedToday = acc.usedToday ?? 0;
            const limitReached = usedToday >= acc.dailyLimit;
            const fallback = accounts.find((account) => account.id === acc.fallbackAccountId);

            return (
              <Card key={acc.id} className="min-w-0 overflow-hidden">
                <div className="flex items-start gap-3 p-4 sm:px-5">
                  <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-[var(--brand-tint)] text-blue-800 dark:text-blue-200">
                    <Server aria-hidden="true" className="size-5" />
                  </div>
                  <div className="min-w-0">
                    <h2 className="break-words text-base font-semibold tracking-tight">{acc.name}</h2>
                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                      <Badge>{providerLabels[acc.provider] ?? acc.provider}</Badge>
                      {acc.isDefault && <Badge variant="info">Default</Badge>}
                      {acc.isFromEnv && <Badge>Environment</Badge>}
                      {acc.status === "connected" ? (
                        <Badge variant="success"><CheckCircle2 className="size-3" /> Connected</Badge>
                      ) : acc.status === "error" ? (
                        <Badge variant="error"><AlertCircle className="size-3" /> Error</Badge>
                      ) : (
                        <Badge variant="warning">Untested</Badge>
                      )}
                    </div>
                  </div>
                </div>

                <dl className="grid gap-4 px-4 pb-4 sm:grid-cols-2 sm:px-5 lg:grid-cols-3">
                  <div className="min-w-0">
                    <dt className="text-xs text-zinc-500 dark:text-zinc-400">Sender</dt>
                    <dd className="mt-1 break-words text-sm font-medium">{acc.senderName}</dd>
                    <dd className="break-all text-xs text-zinc-600 dark:text-zinc-300">{acc.senderEmail}</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-xs text-zinc-500 dark:text-zinc-400">SMTP server</dt>
                    <dd className="mt-1 break-all text-xs"><code>{acc.host}:{acc.port}</code></dd>
                    <dd className="mt-0.5 text-xs text-zinc-600 dark:text-zinc-300">
                      {acc.secure ? "SSL" : acc.requireTls ? "STARTTLS" : "Plain"}
                    </dd>
                  </div>
                  <div className="min-w-0 sm:col-span-2 lg:col-span-1">
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-xs text-zinc-500 dark:text-zinc-400">Daily usage</dt>
                      <dd className="text-sm font-medium tabular-nums">{usedToday} / {acc.dailyLimit}</dd>
                    </div>
                    <dd>
                      {acc.dailyLimit > 0 && (
                        <progress
                          aria-label={`Daily usage for ${acc.name}`}
                          value={Math.max(0, Math.min(usedToday, acc.dailyLimit))}
                          max={acc.dailyLimit}
                          className={`mt-2 block h-1.5 w-full appearance-none overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800 [&::-webkit-progress-bar]:bg-transparent ${limitReached ? "[&::-webkit-progress-value]:bg-amber-500 [&::-moz-progress-bar]:bg-amber-500" : "[&::-webkit-progress-value]:bg-blue-600 [&::-moz-progress-bar]:bg-blue-600"
                            }`}
                        />
                      )}
                      {limitReached && <Badge variant="warning" className="mt-2">Daily limit reached</Badge>}
                      {acc.fallbackAccountId && (
                        <p className="mt-2 break-words text-xs text-zinc-600 dark:text-zinc-300">
                          Fallback: {fallback?.name || "Configured"}
                        </p>
                      )}
                    </dd>
                  </div>
                </dl>
                {acc.lastError && (
                  <p className="mx-4 mb-4 break-words rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-950/50 dark:text-red-300 sm:mx-5">
                    Last error: {acc.lastError}
                  </p>
                )}

                <div className="flex flex-wrap items-center gap-2 border-t border-[color:var(--surface-border)] bg-zinc-50/70 px-4 py-3 dark:bg-zinc-950/30 sm:px-5">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => handleVerify(acc)}
                    loading={testingId === acc.id}
                  >
                    <PlugZap className="w-3.5 h-3.5" />
                    Test Connection
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setTestEmailModal(acc);
                      setTestRecipient(acc.email);
                    }}
                  >
                    <Send className="w-3.5 h-3.5" />
                    Send Test
                  </Button>
                  {!acc.isDefault && (
                    <Button variant="ghost" size="sm" onClick={() => handleSetDefault(acc)}>
                      <Star className="w-3.5 h-3.5" />
                      Set Default
                    </Button>
                  )}
                  <Button variant="ghost" size="sm" aria-label={`Edit ${acc.name}`} title="Edit account" onClick={() => openEdit(acc)}>
                    <Edit3 className="w-3.5 h-3.5" />
                  </Button>
                  <Button variant="ghost" size="sm" aria-label={`Delete ${acc.name}`} title="Delete account" onClick={() => setDeleteTarget(acc)}>
                    <Trash2 className="w-3.5 h-3.5 text-red-500" />
                  </Button>
                </div>
              </Card>
            );
          })}
        </div>
      )}

      {/* Create/Edit Modal */}
      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={editingId ? "Edit SMTP Account" : "Add SMTP Account"}
        description="Credentials are encrypted with AES-256-GCM before storage and never exposed."
        maxWidth="max-w-xl"
      >
        <form onSubmit={handleSave} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <Label>Account Name</Label>
              <Input
                required
                placeholder="Primary Gmail SMTP"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
              />
            </div>
            <div>
              <Label>Provider Preset</Label>
              <Select
                value={form.provider}
                onChange={(e) =>
                  handleProviderChange(e.target.value as "gmail" | "google_workspace" | "outlook" | "custom")
                }
              >
                <option value="gmail">Gmail</option>
                <option value="google_workspace">Google Workspace</option>
                <option value="outlook">Outlook / Microsoft 365</option>
                <option value="custom">Custom SMTP</option>
              </Select>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="sm:col-span-2">
              <Label>SMTP Hostname</Label>
              <Input
                required
                placeholder="smtp.gmail.com"
                value={form.host}
                onChange={(e) => setForm({ ...form, host: e.target.value })}
              />
            </div>
            <div>
              <Label>Port</Label>
              <Input
                required
                type="number"
                value={form.port}
                onChange={(e) => setForm({ ...form, port: Number(e.target.value) })}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <Label>Account Email</Label>
              <Input
                required
                type="email"
                placeholder="you@gmail.com"
                value={form.email}
                onChange={(e) =>
                  setForm({
                    ...form,
                    email: e.target.value,
                    username: form.username || e.target.value,
                    senderEmail: form.senderEmail || e.target.value,
                  })
                }
              />
            </div>
            <div>
              <Label>SMTP Username</Label>
              <Input
                required
                placeholder="you@gmail.com"
                value={form.username}
                onChange={(e) => setForm({ ...form, username: e.target.value })}
              />
            </div>
          </div>

          <div>
            <Label>
              SMTP Password / App Password{" "}
              {editingId && <span className="text-zinc-400">(leave blank to keep existing)</span>}
            </Label>
            <Input
              required={!editingId}
              type="password"
              placeholder="••••••••••••••••"
              value={form.password}
              onChange={(e) => setForm({ ...form, password: e.target.value })}
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <Label>Sender Name</Label>
              <Input
                required
                placeholder="Mailhub"
                value={form.senderName}
                onChange={(e) => setForm({ ...form, senderName: e.target.value })}
              />
            </div>
            <div>
              <Label>Sender Email</Label>
              <Input
                required
                type="email"
                placeholder="support@subhanh.com"
                value={form.senderEmail}
                onChange={(e) => setForm({ ...form, senderEmail: e.target.value })}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <Label>Daily Email Limit (Auto-switch after)</Label>
              <Input
                required
                type="number"
                min={1}
                max={100000}
                value={form.dailyLimit}
                onChange={(e) => setForm({ ...form, dailyLimit: Number(e.target.value) })}
              />
            </div>
            <div>
              <Label>When Limit Reached, Switch To</Label>
              <Select
                value={form.fallbackAccountId}
                onChange={(e) => setForm({ ...form, fallbackAccountId: e.target.value })}
              >
                <option value="">Auto (next available SMTP account)</option>
                {accounts
                  .filter((a) => a.id !== editingId)
                  .map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name} ({a.senderEmail})
                    </option>
                  ))}
              </Select>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-5 pt-1 text-xs">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={form.secure}
                onChange={(e) => setForm({ ...form, secure: e.target.checked })}
              />
              Use SSL/TLS (Port 465)
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={form.requireTls}
                onChange={(e) => setForm({ ...form, requireTls: e.target.checked })}
              />
              Require STARTTLS (Port 587)
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={form.isDefault}
                onChange={(e) => setForm({ ...form, isDefault: e.target.checked })}
              />
              Set as default account
            </label>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setModalOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={saving}>
              {editingId ? "Save Changes" : "Add Account"}
            </Button>
          </div>
        </form>
      </Modal>

      {/* Send Test Email Modal */}
      <Modal
        open={Boolean(testEmailModal)}
        onClose={() => setTestEmailModal(null)}
        title="Send Test Email"
        description={testEmailModal ? `Using ${testEmailModal.name} (${testEmailModal.senderEmail})` : ""}
        maxWidth="max-w-md"
      >
        <form onSubmit={handleSendTest} className="space-y-4">
          <div>
            <Label>Recipient Email</Label>
            <Input
              required
              type="email"
              placeholder="recipient@example.com"
              value={testRecipient}
              onChange={(e) => setTestRecipient(e.target.value)}
            />
          </div>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setTestEmailModal(null)}>
              Cancel
            </Button>
            <Button type="submit" loading={sendingTest}>
              <Send className="w-3.5 h-3.5" />
              Send Test Email
            </Button>
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        onConfirm={handleDelete}
        loading={deleting}
        title="Delete SMTP Account"
        description={`Are you sure you want to delete "${deleteTarget?.name}"? Applications assigned to it will fall back to the default SMTP account.`}
        confirmLabel="Delete"
      />
    </div>
  );
}
