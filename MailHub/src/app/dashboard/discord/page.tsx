"use client";

import React, { useEffect, useState } from "react";
import {
  Webhook,
  Plus,
  Send,
  Edit3,
  Trash2,
  Power,
  Sparkles,
  ScrollText,
  BookmarkPlus,
  RefreshCw,
  Download,
  CopyPlus,
} from "lucide-react";
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  CopyButton,
  EmptyState,
  Input,
  Label,
  Modal,
  Select,
  Textarea,
} from "@/components/ui/primitives";
import { useToast } from "@/components/providers";

interface DiscordWebhookItem {
  id: string;
  webhookId: string;
  name: string;
  urlHint: string;
  description: string | null;
  defaultUsername: string | null;
  defaultAvatarUrl: string | null;
  isActive: boolean;
  totalSent: number;
  lastUsedAt: string | null;
  createdAt: string;
}

interface DiscordTemplateItem {
  id: string;
  name: string;
  description: string | null;
  content: string | null;
  username: string | null;
  avatarUrl: string | null;
  embedsJson: string | null;
}

interface DiscordLogItem {
  id: string;
  messageId: string;
  discordMessageId: string | null;
  content: string | null;
  username: string | null;
  embedsJson: string | null;
  status: string;
  statusCode: number | null;
  durationMs: number | null;
  errorMessage: string | null;
  createdAt: string;
  application: { id: string; name: string } | null;
  discordWebhook: { id: string; webhookId: string; name: string } | null;
}

interface EmbedField {
  name: string;
  value: string;
  inline: boolean;
}

const emptyWebhookForm = {
  name: "",
  url: "",
  description: "",
  defaultUsername: "",
  defaultAvatarUrl: "",
  isActive: true,
};

export default function DiscordWebhooksPage() {
  const { toast } = useToast();
  const [tab, setTab] = useState<"webhooks" | "composer" | "logs">("webhooks");
  const [webhooks, setWebhooks] = useState<DiscordWebhookItem[]>([]);
  const [templates, setTemplates] = useState<DiscordTemplateItem[]>([]);
  const [logs, setLogs] = useState<DiscordLogItem[]>([]);
  const [apps, setApps] = useState<Array<{ id: string; name: string }>>([]);
  const [loading, setLoading] = useState(true);

  // Webhook modal
  const [modalOpen, setModalOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState(emptyWebhookForm);
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DiscordWebhookItem | null>(null);
  const [deleting, setDeleting] = useState(false);

  // Composer state
  const [compWebhookId, setCompWebhookId] = useState("");
  const [compContent, setCompContent] = useState("A new event was triggered!");
  const [compUsername, setCompUsername] = useState("");
  const [compAvatarUrl, setCompAvatarUrl] = useState("");
  const [useEmbed, setUseEmbed] = useState(true);
  const [embedTitle, setEmbedTitle] = useState("New Registration");
  const [embedDesc, setEmbedDesc] = useState("A new user has joined the website.");
  const [embedColor, setEmbedColor] = useState("#57F287");
  const [embedFooter, setEmbedFooter] = useState("Website Notifications");
  const [embedThumb, setEmbedThumb] = useState("");
  const [embedImage, setEmbedImage] = useState("");
  const [embedFields, setEmbedFields] = useState<EmbedField[]>([
    { name: "Status", value: "Successful", inline: true },
  ]);
  const [sendingComp, setSendingComp] = useState(false);
  const [templateName, setTemplateName] = useState("");
  const [savingTpl, setSavingTpl] = useState(false);

  // Logs filters
  const [filterApp, setFilterApp] = useState("");
  const [filterWebhook, setFilterWebhook] = useState("");
  const [filterStatus, setFilterStatus] = useState("");
  const [filterFrom, setFilterFrom] = useState("");
  const [filterTo, setFilterTo] = useState("");

  const loadAll = async () => {
    setLoading(true);
    try {
      const logParams = new URLSearchParams();
      if (filterApp) logParams.set("applicationId", filterApp);
      if (filterWebhook) logParams.set("discordWebhookId", filterWebhook);
      if (filterStatus) logParams.set("status", filterStatus);
      if (filterFrom) logParams.set("dateFrom", filterFrom);
      if (filterTo) logParams.set("dateTo", filterTo);

      const [whRes, tplRes, logRes, appRes] = await Promise.all([
        fetch("/api/dashboard/discord/webhooks"),
        fetch("/api/dashboard/discord/templates"),
        fetch(`/api/dashboard/discord/logs?${logParams.toString()}`),
        fetch("/api/dashboard/applications"),
      ]);

      if (whRes.ok) {
        const d = await whRes.json();
        const list: DiscordWebhookItem[] = d.webhooks || [];
        setWebhooks(list);
        if (list.length > 0 && !compWebhookId) {
          setCompWebhookId(list[0].id);
        }
      }
      if (tplRes.ok) {
        const d = await tplRes.json();
        setTemplates(d.templates || []);
      }
      if (logRes.ok) {
        const d = await logRes.json();
        setLogs(d.logs || []);
      }
      if (appRes.ok) {
        const d = await appRes.json();
        setApps(d.applications || []);
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterApp, filterWebhook, filterStatus, filterFrom, filterTo]);

  const openCreate = () => {
    setEditingId(null);
    setForm(emptyWebhookForm);
    setModalOpen(true);
  };

  const openEdit = (wh: DiscordWebhookItem) => {
    setEditingId(wh.id);
    setForm({
      name: wh.name,
      url: "",
      description: wh.description || "",
      defaultUsername: wh.defaultUsername || "",
      defaultAvatarUrl: wh.defaultAvatarUrl || "",
      isActive: wh.isActive,
    });
    setModalOpen(true);
  };

  const handleSaveWebhook = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const url = editingId
        ? `/api/dashboard/discord/webhooks/${editingId}`
        : "/api/dashboard/discord/webhooks";
      const method = editingId ? "PATCH" : "POST";
      const payload: Record<string, unknown> = { ...form };
      if (editingId && !form.url) delete payload.url;

      const res = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const d = await res.json();
      if (!res.ok) {
        toast({ title: "Error saving webhook", description: d.error, variant: "error" });
        return;
      }
      toast({ title: editingId ? "Webhook updated" : "Webhook added", variant: "success" });
      setModalOpen(false);
      loadAll();
    } finally {
      setSaving(false);
    }
  };

  const handleToggleWebhook = async (wh: DiscordWebhookItem) => {
    await fetch(`/api/dashboard/discord/webhooks/${wh.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ isActive: !wh.isActive }),
    });
    toast({ title: wh.isActive ? "Webhook disabled" : "Webhook enabled", variant: "success" });
    loadAll();
  };

  const handleTestWebhook = async (wh: DiscordWebhookItem) => {
    setTestingId(wh.id);
    try {
      const res = await fetch(`/api/dashboard/discord/webhooks/${wh.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content: `Test message from **Mailhub** (${wh.name})`,
        }),
      });
      const d = await res.json();
      if (res.ok && d.success) {
        toast({ title: "Test message sent to Discord", description: `ID: ${d.messageId}`, variant: "success" });
        loadAll();
      } else {
        toast({ title: "Failed to send test", description: d.error, variant: "error" });
      }
    } finally {
      setTestingId(null);
    }
  };

  const handleDeleteWebhook = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await fetch(`/api/dashboard/discord/webhooks/${deleteTarget.id}`, { method: "DELETE" });
      toast({ title: "Webhook deleted", variant: "success" });
      setDeleteTarget(null);
      loadAll();
    } finally {
      setDeleting(false);
    }
  };

  const hexToDiscordInt = (hex: string) => parseInt(hex.replace("#", ""), 16) || 5763719;

  const buildComposerPayload = () => {
    const embeds = useEmbed
      ? [
        {
          ...(embedTitle ? { title: embedTitle } : {}),
          ...(embedDesc ? { description: embedDesc } : {}),
          color: hexToDiscordInt(embedColor),
          ...(embedFooter ? { footer: { text: embedFooter } } : {}),
          ...(embedThumb ? { thumbnail: { url: embedThumb } } : {}),
          ...(embedImage ? { image: { url: embedImage } } : {}),
          ...(embedFields.filter((f) => f.name && f.value).length > 0
            ? { fields: embedFields.filter((f) => f.name && f.value) }
            : {}),
          timestamp: new Date().toISOString(),
        },
      ]
      : undefined;

    return {
      ...(compContent.trim() ? { content: compContent.trim() } : {}),
      ...(compUsername.trim() ? { username: compUsername.trim() } : {}),
      ...(compAvatarUrl.trim() ? { avatarUrl: compAvatarUrl.trim() } : {}),
      ...(embeds ? { embeds } : {}),
    };
  };

  const handleSendComposed = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!compWebhookId) {
      toast({ title: "Select a Discord webhook first", variant: "error" });
      return;
    }
    setSendingComp(true);
    try {
      const res = await fetch(`/api/dashboard/discord/webhooks/${compWebhookId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildComposerPayload()),
      });
      const d = await res.json();
      if (res.ok && d.success) {
        toast({ title: "Discord message sent!", description: `Message ID: ${d.messageId}`, variant: "success" });
        loadAll();
      } else {
        toast({ title: "Send failed", description: d.error, variant: "error" });
      }
    } finally {
      setSendingComp(false);
    }
  };

  const handleSaveTemplate = async () => {
    if (!templateName.trim()) {
      toast({ title: "Enter a template name", variant: "error" });
      return;
    }
    setSavingTpl(true);
    try {
      const payload = buildComposerPayload();
      const res = await fetch("/api/dashboard/discord/templates", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: templateName.trim(),
          content: payload.content || "",
          username: payload.username || "",
          avatarUrl: compAvatarUrl.trim() || "",
          embedsJson: payload.embeds ? JSON.stringify(payload.embeds) : undefined,
        }),
      });
      if (res.ok) {
        toast({ title: "Discord template saved", variant: "success" });
        setTemplateName("");
        loadAll();
      }
    } finally {
      setSavingTpl(false);
    }
  };

  const applyTemplate = (tpl: DiscordTemplateItem) => {
    setCompContent(tpl.content || "");
    setCompUsername(tpl.username || "");
    setCompAvatarUrl(tpl.avatarUrl || "");
    if (tpl.embedsJson) {
      try {
        const arr = JSON.parse(tpl.embedsJson) as Array<{
          title?: string;
          description?: string;
          color?: number;
          footer?: { text?: string };
          thumbnail?: { url?: string };
          image?: { url?: string };
          fields?: EmbedField[];
        }>;
        if (arr[0]) {
          setUseEmbed(true);
          setEmbedTitle(arr[0].title || "");
          setEmbedDesc(arr[0].description || "");
          setEmbedColor(
            arr[0].color ? `#${arr[0].color.toString(16).padStart(6, "0")}` : "#57F287"
          );
          setEmbedFooter(arr[0].footer?.text || "");
          setEmbedThumb(arr[0].thumbnail?.url || "");
          setEmbedImage(arr[0].image?.url || "");
          setEmbedFields(arr[0].fields || []);
        }
      } catch {
        setUseEmbed(false);
      }
    } else {
      setUseEmbed(false);
    }
    toast({ title: `Loaded template "${tpl.name}"`, variant: "success" });
  };

  const selectedWebhook = webhooks.find((w) => w.id === compWebhookId);

  const buildDiscordExportUrl = (format: "csv" | "json") => {
    const p = new URLSearchParams();
    p.set("format", format);
    if (filterApp) p.set("applicationId", filterApp);
    if (filterWebhook) p.set("discordWebhookId", filterWebhook);
    if (filterStatus) p.set("status", filterStatus);
    if (filterFrom) p.set("dateFrom", filterFrom);
    if (filterTo) p.set("dateTo", filterTo);
    return `/api/dashboard/discord/logs/export?${p.toString()}`;
  };

  const handleResendDiscordLog = async (log: DiscordLogItem) => {
    const res = await fetch("/api/dashboard/discord/logs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: log.id }),
    });
    const d = await res.json();
    if (res.ok && d.success) {
      toast({ title: "Discord message resent", description: `ID: ${d.messageId}`, variant: "success" });
      loadAll();
    } else {
      toast({ title: "Resend failed", description: d.error, variant: "error" });
    }
  };

  const handleCloneDiscordLog = (log: DiscordLogItem) => {
    if (log.discordWebhook?.id) setCompWebhookId(log.discordWebhook.id);
    setCompContent(log.content || "");
    setCompUsername(log.username || "");
    if (log.embedsJson) {
      try {
        const arr = JSON.parse(log.embedsJson) as Array<{
          title?: string;
          description?: string;
          color?: number;
          footer?: { text?: string };
          thumbnail?: { url?: string };
          image?: { url?: string };
          fields?: EmbedField[];
        }>;
        if (arr[0]) {
          setUseEmbed(true);
          setEmbedTitle(arr[0].title || "");
          setEmbedDesc(arr[0].description || "");
          setEmbedColor(
            arr[0].color ? `#${arr[0].color.toString(16).padStart(6, "0")}` : "#57F287"
          );
          setEmbedFooter(arr[0].footer?.text || "");
          setEmbedThumb(arr[0].thumbnail?.url || "");
          setEmbedImage(arr[0].image?.url || "");
          setEmbedFields(arr[0].fields || []);
        }
      } catch {
        setUseEmbed(false);
      }
    } else {
      setUseEmbed(false);
    }
    setTab("composer");
    toast({ title: "Loaded into Composer", variant: "success" });
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Discord Webhooks</h1>
          <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
            Send Discord notifications through Mailhub. Webhook URLs are encrypted at rest.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={loadAll} loading={loading}>
            <RefreshCw className="w-3.5 h-3.5" />
            Refresh
          </Button>
          <Button size="sm" onClick={openCreate}>
            <Plus className="w-4 h-4" />
            Add Webhook
          </Button>
        </div>
      </div>

      <div role="group" aria-label="Discord views" className="flex flex-wrap gap-1 border-b border-[color:var(--surface-border)] pb-2">
        {([
          { id: "webhooks", label: "Webhooks", count: webhooks.length, icon: Webhook },
          { id: "composer", label: "Message Composer", icon: Sparkles },
          { id: "logs", label: "Discord Logs", count: logs.length, icon: ScrollText },
        ] as const).map(({ id, label, icon: Icon, ...view }) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id)}
            aria-pressed={tab === id}
            className={`inline-flex items-center gap-2 rounded-lg px-3 py-2 text-xs font-medium transition-colors sm:text-sm ${tab === id
                ? "bg-[var(--brand-tint)] text-blue-800 dark:text-blue-200"
                : "text-zinc-600 hover:bg-[var(--surface)] dark:text-zinc-400"
              }`}
          >
            <Icon aria-hidden="true" className="size-4" />
            {label}
            {"count" in view && <span className="rounded-full bg-[var(--surface)] px-1.5 text-[11px] tabular-nums">{view.count}</span>}
          </button>
        ))}
      </div>

      {/* TAB 1: Webhooks */}
      {tab === "webhooks" &&
        (webhooks.length === 0 && !loading ? (
          <EmptyState
            icon={Webhook}
            title="No Discord webhooks added"
            description="Add an incoming Discord webhook URL to start sending rich notifications through Mailhub."
            action={<Button onClick={openCreate}>Add Webhook</Button>}
          />
        ) : (
          <div className="grid gap-4">
            {webhooks.map((wh) => (
              <Card key={wh.id} className="min-w-0 overflow-hidden">
                <div className="flex min-w-0 items-start gap-3 p-4 sm:px-5">
                  <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-indigo-50 text-indigo-700 dark:bg-indigo-950/70 dark:text-indigo-300">
                    <Webhook aria-hidden="true" className="size-5" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="break-all text-base font-semibold tracking-tight">{wh.name}</h2>
                      <Badge variant={wh.isActive ? "success" : "default"}>
                        {wh.isActive ? "Active" : "Disabled"}
                      </Badge>
                    </div>
                    {wh.description && (
                      <p className="mt-1 break-words text-sm text-zinc-500 dark:text-zinc-400">{wh.description}</p>
                    )}
                  </div>
                </div>

                <dl className="grid gap-4 px-4 pb-4 sm:grid-cols-2 sm:px-5 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)]">
                  <div className="min-w-0">
                    <dt className="text-xs text-zinc-500 dark:text-zinc-400">Masked endpoint</dt>
                    <dd className="mt-1 break-all text-xs"><code>{wh.urlHint}</code></dd>
                  </div>
                  <div>
                    <dt className="text-xs text-zinc-500 dark:text-zinc-400">Messages sent</dt>
                    <dd className="mt-1 text-sm font-semibold tabular-nums">{wh.totalSent}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-zinc-500 dark:text-zinc-400">Last used</dt>
                    <dd className="mt-1 text-sm">
                      {wh.lastUsedAt ? new Date(wh.lastUsedAt).toLocaleString() : "Never"}
                    </dd>
                  </div>
                </dl>

                <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[color:var(--surface-border)] bg-zinc-50/70 px-4 py-3 dark:bg-zinc-950/30 sm:px-5">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <code className="break-all text-xs text-zinc-600 dark:text-zinc-300">{wh.webhookId}</code>
                    <CopyButton text={wh.webhookId} label="Copy ID" />
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => handleTestWebhook(wh)}
                      loading={testingId === wh.id}
                      disabled={!wh.isActive}
                    >
                      <Send className="w-3.5 h-3.5" />
                      Test
                    </Button>
                    <Button variant="outline" size="sm" onClick={() => handleToggleWebhook(wh)}>
                      <Power className="w-3.5 h-3.5" />
                      {wh.isActive ? "Disable" : "Enable"}
                    </Button>
                    <Button variant="ghost" size="sm" aria-label={`Edit ${wh.name}`} title="Edit webhook" onClick={() => openEdit(wh)}>
                      <Edit3 className="w-3.5 h-3.5" />
                    </Button>
                    <Button variant="ghost" size="sm" aria-label={`Delete ${wh.name}`} title="Delete webhook" onClick={() => setDeleteTarget(wh)}>
                      <Trash2 className="w-3.5 h-3.5 text-red-500" />
                    </Button>
                  </div>
                </div>
              </Card>
            ))}
          </div>
        ))}

      {/* TAB 2: Visual Composer */}
      {tab === "composer" && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <Card className="p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold">Visual Message Composer</h2>
              {templates.length > 0 && (
                <Select
                  className="w-44 h-8 text-xs"
                  defaultValue=""
                  onChange={(e) => {
                    const found = templates.find((t) => t.id === e.target.value);
                    if (found) applyTemplate(found);
                  }}
                >
                  <option value="" disabled>
                    Load template...
                  </option>
                  {templates.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </Select>
              )}
            </div>

            <form onSubmit={handleSendComposed} className="space-y-3">
              <div>
                <Label>Target Webhook</Label>
                <Select
                  required
                  value={compWebhookId}
                  onChange={(e) => setCompWebhookId(e.target.value)}
                >
                  <option value="" disabled>
                    Select a webhook
                  </option>
                  {webhooks.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name} ({w.webhookId})
                    </option>
                  ))}
                </Select>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <Label>Bot Username Override</Label>
                  <Input
                    placeholder={selectedWebhook?.defaultUsername || "Mailhub Bot"}
                    value={compUsername}
                    onChange={(e) => setCompUsername(e.target.value)}
                  />
                </div>
                <div>
                  <Label>Bot Avatar URL</Label>
                  <Input
                    type="url"
                    placeholder="https://..."
                    value={compAvatarUrl}
                    onChange={(e) => setCompAvatarUrl(e.target.value)}
                  />
                </div>
              </div>

              <div>
                <Label>Plain Text Content</Label>
                <Textarea
                  rows={2}
                  placeholder="Optional message text..."
                  value={compContent}
                  onChange={(e) => setCompContent(e.target.value)}
                />
              </div>

              <label className="flex items-center gap-2 text-xs font-medium cursor-pointer pt-1">
                <input
                  type="checkbox"
                  checked={useEmbed}
                  onChange={(e) => setUseEmbed(e.target.checked)}
                />
                Include Rich Embed
              </label>

              {useEmbed && (
                <div className="space-y-3 rounded-md border border-zinc-200 dark:border-zinc-800 p-3.5">
                  <div className="grid grid-cols-3 gap-3">
                    <div className="col-span-2">
                      <Label>Embed Title</Label>
                      <Input value={embedTitle} onChange={(e) => setEmbedTitle(e.target.value)} />
                    </div>
                    <div>
                      <Label>Color</Label>
                      <Input
                        type="color"
                        className="h-9 p-1 cursor-pointer"
                        value={embedColor}
                        onChange={(e) => setEmbedColor(e.target.value)}
                      />
                    </div>
                  </div>

                  <div>
                    <Label>Embed Description</Label>
                    <Textarea
                      rows={2}
                      value={embedDesc}
                      onChange={(e) => setEmbedDesc(e.target.value)}
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <Label>Thumbnail URL</Label>
                      <Input
                        type="url"
                        placeholder="https://..."
                        value={embedThumb}
                        onChange={(e) => setEmbedThumb(e.target.value)}
                      />
                    </div>
                    <div>
                      <Label>Image URL</Label>
                      <Input
                        type="url"
                        placeholder="https://..."
                        value={embedImage}
                        onChange={(e) => setEmbedImage(e.target.value)}
                      />
                    </div>
                  </div>

                  <div>
                    <Label>Footer Text</Label>
                    <Input value={embedFooter} onChange={(e) => setEmbedFooter(e.target.value)} />
                  </div>

                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <Label className="mb-0">Embed Fields</Label>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() =>
                          setEmbedFields([...embedFields, { name: "", value: "", inline: true }])
                        }
                      >
                        + Add Field
                      </Button>
                    </div>
                    {embedFields.map((f, idx) => (
                      <div key={idx} className="grid grid-cols-5 gap-2 items-center">
                        <Input
                          className="col-span-2"
                          placeholder="Field name"
                          value={f.name}
                          onChange={(e) => {
                            const next = [...embedFields];
                            next[idx].name = e.target.value;
                            setEmbedFields(next);
                          }}
                        />
                        <Input
                          className="col-span-2"
                          placeholder="Value"
                          value={f.value}
                          onChange={(e) => {
                            const next = [...embedFields];
                            next[idx].value = e.target.value;
                            setEmbedFields(next);
                          }}
                        />
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() =>
                            setEmbedFields(embedFields.filter((_, i) => i !== idx))
                          }
                        >
                          <Trash2 className="w-3.5 h-3.5 text-red-500" />
                        </Button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
                <div className="flex items-center gap-2">
                  <Input
                    placeholder="Template name..."
                    className="w-40 h-8 text-xs"
                    value={templateName}
                    onChange={(e) => setTemplateName(e.target.value)}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={handleSaveTemplate}
                    loading={savingTpl}
                  >
                    <BookmarkPlus className="w-3.5 h-3.5" />
                    Save Template
                  </Button>
                </div>
                <Button type="submit" loading={sendingComp}>
                  <Send className="w-3.5 h-3.5" />
                  Send Test Message
                </Button>
              </div>
            </form>
          </Card>

          {/* Live Discord Preview */}
          <Card className="p-5 space-y-4">
            <h2 className="text-sm font-semibold">Live Discord Preview</h2>
            <div className="rounded-lg bg-[#313338] text-[#DBDEE1] p-4 font-sans text-sm space-y-2">
              <div className="flex items-start gap-3">
                <div className="w-9 h-9 rounded-full bg-[#5865F2] flex items-center justify-center text-white font-semibold text-xs shrink-0 overflow-hidden">
                  {compAvatarUrl || selectedWebhook?.defaultAvatarUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={compAvatarUrl || selectedWebhook?.defaultAvatarUrl || ""}
                      alt="Bot avatar"
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    "APP"
                  )}
                </div>
                <div className="flex-1 min-w-0 space-y-1.5">
                  <div className="flex items-center gap-1.5">
                    <span className="font-semibold text-white text-sm">
                      {compUsername || selectedWebhook?.defaultUsername || "Mailhub Bot"}
                    </span>
                    <span className="text-[10px] bg-[#5865F2] text-white px-1 py-0.2 rounded font-semibold">
                      APP
                    </span>
                    <span className="text-[11px] text-[#949BA4]">Today at 12:00 PM</span>
                  </div>

                  {compContent && <p className="text-[13px] whitespace-pre-wrap">{compContent}</p>}

                  {useEmbed && (
                    <div
                      className="rounded bg-[#2B2D31] p-3 border-l-4 max-w-md space-y-2"
                      style={{ borderLeftColor: embedColor }}
                    >
                      {embedTitle && <p className="font-semibold text-white text-sm">{embedTitle}</p>}
                      {embedDesc && <p className="text-xs text-[#DBDEE1]">{embedDesc}</p>}
                      {embedFields.filter((f) => f.name && f.value).length > 0 && (
                        <div className="grid grid-cols-2 gap-2 pt-1">
                          {embedFields
                            .filter((f) => f.name && f.value)
                            .map((f, i) => (
                              <div key={i} className="text-xs">
                                <p className="font-semibold text-white">{f.name}</p>
                                <p className="text-[#DBDEE1]">{f.value}</p>
                              </div>
                            ))}
                        </div>
                      )}
                      {embedFooter && (
                        <p className="text-[11px] text-[#949BA4] pt-1">{embedFooter}</p>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </Card>
        </div>
      )}

      {/* TAB 3: Discord Logs */}
      {tab === "logs" && (
        <div className="space-y-4">
          <Card className="p-4 flex flex-wrap items-center gap-2">
            <Select
              className="w-44"
              value={filterApp}
              onChange={(e) => setFilterApp(e.target.value)}
            >
              <option value="">All Applications</option>
              {apps.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </Select>
            <Select
              className="w-44"
              value={filterWebhook}
              onChange={(e) => setFilterWebhook(e.target.value)}
            >
              <option value="">All Webhooks</option>
              {webhooks.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </Select>
            <Select
              className="w-36"
              value={filterStatus}
              onChange={(e) => setFilterStatus(e.target.value)}
            >
              <option value="">All Statuses</option>
              <option value="sent">Sent</option>
              <option value="failed">Failed</option>
              <option value="rate_limited">Rate Limited</option>
            </Select>
            <Input
              type="date"
              className="w-36"
              value={filterFrom}
              onChange={(e) => setFilterFrom(e.target.value)}
            />
            <Input
              type="date"
              className="w-36"
              value={filterTo}
              onChange={(e) => setFilterTo(e.target.value)}
            />
            <div className="flex items-center gap-2 ml-auto">
              <a href={buildDiscordExportUrl("csv")}>
                <Button variant="outline" size="sm">
                  <Download className="w-3.5 h-3.5" />
                  CSV
                </Button>
              </a>
              <a href={buildDiscordExportUrl("json")}>
                <Button variant="outline" size="sm">
                  <Download className="w-3.5 h-3.5" />
                  JSON
                </Button>
              </a>
            </div>
          </Card>

          <Card className="overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/50 text-zinc-500">
                  <tr>
                    <th className="px-4 py-3 font-medium">Message ID</th>
                    <th className="px-4 py-3 font-medium">Application</th>
                    <th className="px-4 py-3 font-medium">Webhook</th>
                    <th className="px-4 py-3 font-medium">Status</th>
                    <th className="px-4 py-3 font-medium">Response Time</th>
                    <th className="px-4 py-3 font-medium">Error</th>
                    <th className="px-4 py-3 font-medium">Timestamp</th>
                    <th className="px-4 py-3 font-medium text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
                  {logs.length === 0 && (
                    <tr>
                      <td colSpan={8} className="px-4 py-8 text-center text-zinc-500">
                        No Discord logs found.
                      </td>
                    </tr>
                  )}
                  {logs.map((l) => (
                    <tr key={l.id}>
                      <td className="px-4 py-3 font-mono">{l.messageId}</td>
                      <td className="px-4 py-3 text-zinc-500">
                        {l.application?.name || "Dashboard Composer"}
                      </td>
                      <td className="px-4 py-3">{l.discordWebhook?.name || "-"}</td>
                      <td className="px-4 py-3">
                        <Badge
                          variant={
                            l.status === "sent"
                              ? "success"
                              : l.status === "rate_limited"
                                ? "warning"
                                : "error"
                          }
                        >
                          {l.status}
                        </Badge>
                      </td>
                      <td className="px-4 py-3 text-zinc-500">
                        {l.durationMs ? `${l.durationMs}ms` : "-"}
                      </td>
                      <td className="px-4 py-3 text-red-500 truncate max-w-[200px]">
                        {l.errorMessage || "-"}
                      </td>
                      <td className="px-4 py-3 text-zinc-500 whitespace-nowrap">
                        {new Date(l.createdAt).toLocaleString()}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center gap-1">
                          <Button
                            variant="ghost"
                            size="sm"
                            title="Clone into Composer"
                            onClick={() => handleCloneDiscordLog(l)}
                          >
                            <CopyPlus className="w-3.5 h-3.5" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            title="Resend message"
                            onClick={() => handleResendDiscordLog(l)}
                          >
                            <Send className="w-3.5 h-3.5" />
                          </Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        </div>
      )}

      {/* Add/Edit Webhook Modal */}
      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={editingId ? "Edit Discord Webhook" : "Add Discord Webhook"}
        description="Webhook URLs are validated against discord.com and encrypted with AES-256-GCM."
      >
        <form onSubmit={handleSaveWebhook} className="space-y-4">
          <div>
            <Label>Webhook Name</Label>
            <Input
              required
              placeholder="Signup Alerts"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
          </div>
          <div>
            <Label>
              Discord Webhook URL{" "}
              {editingId && <span className="text-zinc-400">(leave blank to keep existing)</span>}
            </Label>
            <Input
              required={!editingId}
              type="url"
              placeholder="https://discord.com/api/webhooks/123456789/..."
              value={form.url}
              onChange={(e) => setForm({ ...form, url: e.target.value })}
            />
          </div>
          <div>
            <Label>Description</Label>
            <Input
              placeholder="Posts new user registrations to #alerts"
              value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
            />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <Label>Default Bot Display Name</Label>
              <Input
                placeholder="Website Notifications"
                value={form.defaultUsername}
                onChange={(e) => setForm({ ...form, defaultUsername: e.target.value })}
              />
            </div>
            <div>
              <Label>Default Avatar URL</Label>
              <Input
                type="url"
                placeholder="https://..."
                value={form.defaultAvatarUrl}
                onChange={(e) => setForm({ ...form, defaultAvatarUrl: e.target.value })}
              />
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setModalOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={saving}>
              {editingId ? "Save Changes" : "Add Webhook"}
            </Button>
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        onConfirm={handleDeleteWebhook}
        loading={deleting}
        title="Delete Discord Webhook"
        description={`Delete "${deleteTarget?.name}"? Applications assigned to it will no longer be able to send to this channel.`}
        confirmLabel="Delete"
      />
    </div>
  );
}
