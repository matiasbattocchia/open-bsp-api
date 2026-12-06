"use client";

import React, { useEffect, useState } from "react";
import { AppWindow, Plus, Edit3, Trash2, Power, ExternalLink } from "lucide-react";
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
  Textarea,
} from "@/components/ui/primitives";
import { useToast } from "@/components/providers";

interface Application {
  id: string;
  name: string;
  websiteUrl: string;
  description: string | null;
  smtpAccountId: string | null;
  smtpAccount: { id: string; name: string; senderEmail: string; status: string } | null;
  discordWebhooks?: Array<{
    discordWebhook: { id: string; webhookId: string; name: string; isActive: boolean };
  }>;
  dailyLimit: number;
  dailyDiscordLimit?: number;
  rateLimitPerMin: number;
  usedToday: number;
  isActive: boolean;
  createdAt: string;
  _count: { apiKeys: number; emailLogs: number; discordLogs?: number };
}

interface SmtpOption {
  id: string;
  name: string;
  senderEmail: string;
}

interface DiscordWebhookOption {
  id: string;
  webhookId: string;
  name: string;
}

const emptyForm = {
  name: "",
  websiteUrl: "https://",
  description: "",
  smtpAccountId: "",
  dailyLimit: 1000,
  dailyDiscordLimit: 1000,
  rateLimitPerMin: 60,
  discordWebhookIds: [] as string[],
  isActive: true,
};

export default function ApplicationsPage() {
  const { toast } = useToast();
  const [apps, setApps] = useState<Application[]>([]);
  const [smtpAccounts, setSmtpAccounts] = useState<SmtpOption[]>([]);
  const [discordWebhooks, setDiscordWebhooks] = useState<DiscordWebhookOption[]>([]);
  const [loading, setLoading] = useState(true);

  const [modalOpen, setModalOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState(emptyForm);
  const [saving, setSaving] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<Application | null>(null);
  const [deleting, setDeleting] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const [appsRes, smtpRes, discordRes] = await Promise.all([
        fetch("/api/dashboard/applications"),
        fetch("/api/dashboard/smtp"),
        fetch("/api/dashboard/discord/webhooks"),
      ]);
      if (appsRes.ok) {
        const d = await appsRes.json();
        setApps(d.applications || []);
      }
      if (smtpRes.ok) {
        const d = await smtpRes.json();
        setSmtpAccounts(d.accounts || []);
      }
      if (discordRes.ok) {
        const d = await discordRes.json();
        setDiscordWebhooks(d.webhooks || []);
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

  const openEdit = (app: Application) => {
    setEditingId(app.id);
    setForm({
      name: app.name,
      websiteUrl: app.websiteUrl,
      description: app.description || "",
      smtpAccountId: app.smtpAccountId || "",
      dailyLimit: app.dailyLimit,
      dailyDiscordLimit: app.dailyDiscordLimit || 1000,
      rateLimitPerMin: app.rateLimitPerMin || 60,
      discordWebhookIds: (app.discordWebhooks || []).map((w) => w.discordWebhook.id),
      isActive: app.isActive,
    });
    setModalOpen(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const url = editingId
        ? `/api/dashboard/applications/${editingId}`
        : "/api/dashboard/applications";
      const method = editingId ? "PATCH" : "POST";
      const res = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...form,
          smtpAccountId: form.smtpAccountId || null,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        toast({ title: "Error saving application", description: data.error, variant: "error" });
        return;
      }
      toast({
        title: editingId ? "Application updated" : "Application created",
        variant: "success",
      });
      setModalOpen(false);
      load();
    } finally {
      setSaving(false);
    }
  };

  const toggleStatus = async (app: Application) => {
    await fetch(`/api/dashboard/applications/${app.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ isActive: !app.isActive }),
    });
    toast({
      title: app.isActive ? "Application disabled" : "Application enabled",
      variant: "success",
    });
    load();
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await fetch(`/api/dashboard/applications/${deleteTarget.id}`, { method: "DELETE" });
      toast({ title: "Application deleted", variant: "success" });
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
          <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Applications</h1>
          <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
            Register external websites and services that send emails through Mailhub.
          </p>
        </div>
        <Button onClick={openCreate}>
          <Plus className="w-4 h-4" />
          New Application
        </Button>
      </div>

      {!loading && apps.length === 0 ? (
        <EmptyState
          icon={AppWindow}
          title="No applications registered"
          description="Create an application for each website or backend service that needs an API key."
          action={<Button onClick={openCreate}>New Application</Button>}
        />
      ) : (
        <div className="grid gap-4">
          {apps.map((app) => {
            const limitReached = app.usedToday >= app.dailyLimit;

            return (
              <Card key={app.id} className="min-w-0 overflow-hidden">
                <div className="flex items-start gap-3 p-4 sm:px-5">
                  <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-[var(--brand-tint)] text-blue-800 dark:text-blue-200">
                    <AppWindow aria-hidden="true" className="size-5" />
                  </span>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="break-words text-base font-semibold tracking-tight">{app.name}</h2>
                      <Badge variant={app.isActive ? "success" : "default"}>{app.isActive ? "Active" : "Disabled"}</Badge>
                    </div>
                    <a
                      href={app.websiteUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="mt-1 inline-flex items-start gap-1 break-all text-xs text-blue-700 hover:underline dark:text-blue-300"
                    >
                      <span>{app.websiteUrl}</span>
                      <ExternalLink aria-hidden="true" className="mt-px size-3 shrink-0" />
                    </a>
                    {app.description && <p className="mt-1.5 break-words text-sm text-zinc-500 dark:text-zinc-400">{app.description}</p>}
                  </div>
                </div>

                <div className="grid gap-4 px-4 pb-4 sm:px-5 lg:grid-cols-3">
                  <dl className="grid grid-cols-3 gap-2 rounded-lg bg-zinc-50 p-3 dark:bg-zinc-950/50">
                    {[
                      { label: "API keys", count: app._count.apiKeys },
                      { label: "Emails", count: app._count.emailLogs },
                      { label: "Discord webhooks", count: app.discordWebhooks?.length ?? 0 },
                    ].map(({ label, count }) => (
                      <div key={label}>
                        <dt className="text-xs text-zinc-500 dark:text-zinc-400">{label}</dt>
                        <dd className="mt-1 text-base font-semibold tabular-nums">{count}</dd>
                      </div>
                    ))}
                  </dl>
                  <dl className="grid grid-cols-2 gap-2 rounded-lg bg-zinc-50 p-3 dark:bg-zinc-950/50">
                    <div className="min-w-0">
                      <dt className="text-xs text-zinc-500 dark:text-zinc-400">SMTP routing</dt>
                      <dd className="mt-1 break-words text-sm font-medium">{app.smtpAccount?.name ?? "System default"}</dd>
                    </div>
                    <div>
                      <dt className="text-xs text-zinc-500 dark:text-zinc-400">Rate limit</dt>
                      <dd className="mt-1 text-sm font-medium tabular-nums">{app.rateLimitPerMin || 60} req/min</dd>
                    </div>
                  </dl>
                  <div className="rounded-lg bg-zinc-50 p-3 dark:bg-zinc-950/50">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs text-zinc-500 dark:text-zinc-400">Emails today</span>
                      <span className="text-sm font-medium tabular-nums">{app.usedToday} / {app.dailyLimit}</span>
                    </div>
                    {app.dailyLimit > 0 && (
                      <progress
                        aria-label={`Daily email usage for ${app.name}`}
                        value={Math.max(0, Math.min(app.usedToday, app.dailyLimit))}
                        max={app.dailyLimit}
                        className={`mt-2.5 block h-1.5 w-full appearance-none overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800 [&::-webkit-progress-bar]:bg-transparent ${limitReached ? "[&::-webkit-progress-value]:bg-amber-500 [&::-moz-progress-bar]:bg-amber-500" : "[&::-webkit-progress-value]:bg-blue-600 [&::-moz-progress-bar]:bg-blue-600"
                          }`}
                      />
                    )}
                    {limitReached && <Badge variant="warning" className="mt-2">Daily limit reached</Badge>}
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[color:var(--surface-border)] px-4 py-3 sm:px-5">
                  <Button variant="outline" size="sm" onClick={() => toggleStatus(app)}>
                    <Power className="size-3.5" />
                    {app.isActive ? "Disable" : "Enable"}
                  </Button>
                  <Button variant="ghost" size="sm" aria-label={`Edit ${app.name}`} title="Edit application" onClick={() => openEdit(app)}>
                    <Edit3 className="size-3.5" />
                  </Button>
                  <Button variant="ghost" size="sm" aria-label={`Delete ${app.name}`} title="Delete application" onClick={() => setDeleteTarget(app)}>
                    <Trash2 className="size-3.5 text-red-500" />
                  </Button>
                </div>
              </Card>
            );
          })}
        </div>
      )}

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={editingId ? "Edit Application" : "Register Application"}
      >
        <form onSubmit={handleSave} className="space-y-4">
          <div>
            <Label>Application Name</Label>
            <Input
              required
              placeholder="My SaaS App"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
          </div>
          <div>
            <Label>Website URL</Label>
            <Input
              required
              type="url"
              placeholder="https://myapp.com"
              value={form.websiteUrl}
              onChange={(e) => setForm({ ...form, websiteUrl: e.target.value })}
            />
          </div>
          <div>
            <Label>Description</Label>
            <Textarea
              rows={2}
              placeholder="Transactional auth and billing emails"
              value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
            />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <Label>Assigned SMTP Account</Label>
              <Select
                value={form.smtpAccountId}
                onChange={(e) => setForm({ ...form, smtpAccountId: e.target.value })}
              >
                <option value="">Use Default SMTP Account</option>
                {smtpAccounts.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.senderEmail})
                  </option>
                ))}
              </Select>
            </div>
            <div>
              <Label>Daily Email Limit</Label>
              <Input
                required
                type="number"
                min={1}
                value={form.dailyLimit}
                onChange={(e) => setForm({ ...form, dailyLimit: Number(e.target.value) })}
              />
            </div>
            <div>
              <Label>Rate Limit (req / min)</Label>
              <Input
                required
                type="number"
                min={1}
                max={10000}
                value={form.rateLimitPerMin}
                onChange={(e) => setForm({ ...form, rateLimitPerMin: Number(e.target.value) })}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <Label>Daily Discord Message Limit</Label>
              <Input
                required
                type="number"
                min={1}
                value={form.dailyDiscordLimit}
                onChange={(e) => setForm({ ...form, dailyDiscordLimit: Number(e.target.value) })}
              />
            </div>
            <div>
              <Label>Assigned Discord Webhooks</Label>
              <div className="max-h-28 overflow-y-auto rounded-md border border-zinc-200 dark:border-zinc-800 p-2 space-y-1.5 text-xs">
                {discordWebhooks.length === 0 ? (
                  <span className="text-zinc-400">No Discord webhooks created yet.</span>
                ) : (
                  discordWebhooks.map((w) => (
                    <label key={w.id} className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={form.discordWebhookIds.includes(w.id)}
                        onChange={() =>
                          setForm((prev) => ({
                            ...prev,
                            discordWebhookIds: prev.discordWebhookIds.includes(w.id)
                              ? prev.discordWebhookIds.filter((id) => id !== w.id)
                              : [...prev.discordWebhookIds, w.id],
                          }))
                        }
                      />
                      <span className="truncate">
                        {w.name} ({w.webhookId})
                      </span>
                    </label>
                  ))
                )}
              </div>
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setModalOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={saving}>
              {editingId ? "Save Changes" : "Create Application"}
            </Button>
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        onConfirm={handleDelete}
        loading={deleting}
        title="Delete Application"
        description={`Deleting "${deleteTarget?.name}" will permanently delete all associated API keys.`}
        confirmLabel="Delete"
      />
    </div>
  );
}
