"use client";

import React, { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ShieldCheck, Play, User, Download, Upload, Mail, Clock, Bell } from "lucide-react";
import { Badge, Button, Card, Input, Label, Select } from "@/components/ui/primitives";
import { useTheme, useToast } from "@/components/providers";

interface Profile {
  uid: string;
  email: string;
  name: string;
  avatar?: string | null;
  role?: string;
  createdAt?: string;
  lastLogin?: string;
  metadata?: Record<string, unknown>;
}

interface SettingsData {
  user: Profile;
  security: {
    authorizedEmails: string[];
    requireHttps: boolean;
    corsEnabled: boolean;
    nodeEnv: string;
    smtpEnvEnabled: boolean;
    smtpEnvHost: string;
    smtpEnvFrom: string;
  };
  queue: {
    pendingJobs: number;
    failedJobs: number;
  };
  autoBackup?: {
    enabled: boolean;
    email: string;
    intervalHours: number;
    lastRun: string | null;
  };
  notifications?: {
    enabled: boolean;
    discordWebhookId: string;
    email: string;
    onEmailFailure: boolean;
    onQuotaWarning: boolean;
    onBackup: boolean;
  };
  discordWebhooks?: Array<{ id: string; name: string }>;
}

export default function SettingsPage() {
  const router = useRouter();
  const { toast } = useToast();
  const { setTheme } = useTheme();
  const [data, setData] = useState<SettingsData | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);

  const [name, setName] = useState("");
  const [avatar, setAvatar] = useState("");
  const [prefTheme, setPrefTheme] = useState("dark");
  const [savingProfile, setSavingProfile] = useState(false);
  const [runningQueue, setRunningQueue] = useState(false);
  const [togglingCors, setTogglingCors] = useState(false);
  const [togglingHttps, setTogglingHttps] = useState(false);
  const [importingBackup, setImportingBackup] = useState(false);
  const [backupPassphrase, setBackupPassphrase] = useState("");
  const [autoBackupEnabled, setAutoBackupEnabled] = useState(false);
  const [autoBackupEmail, setAutoBackupEmail] = useState("");
  const [autoBackupInterval, setAutoBackupInterval] = useState("24");
  const [savingAutoBackup, setSavingAutoBackup] = useState(false);
  const [runningAutoBackup, setRunningAutoBackup] = useState(false);
  const [notifyEnabled, setNotifyEnabled] = useState(false);
  const [notifyDiscordWebhookId, setNotifyDiscordWebhookId] = useState("");
  const [notifyEmail, setNotifyEmail] = useState("");
  const [notifyOnEmailFailure, setNotifyOnEmailFailure] = useState(true);
  const [notifyOnQuotaWarning, setNotifyOnQuotaWarning] = useState(true);
  const [notifyOnBackup, setNotifyOnBackup] = useState(true);
  const [savingNotifications, setSavingNotifications] = useState(false);
  const [testingNotification, setTestingNotification] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const load = async () => {
    const [settingsRes, profileRes] = await Promise.all([
      fetch("/api/dashboard/settings"),
      fetch("/api/auth/profile"),
    ]);

    if (settingsRes.status === 401 || profileRes.status === 401) {
      router.replace("/login");
      return;
    }

    if (settingsRes.ok) {
      const sData = (await settingsRes.json()) as SettingsData;
      setData(sData);
      if (sData.autoBackup) {
        setAutoBackupEnabled(sData.autoBackup.enabled);
        setAutoBackupEmail(sData.autoBackup.email);
        setAutoBackupInterval(String(sData.autoBackup.intervalHours || 24));
      }
      if (sData.notifications) {
        setNotifyEnabled(sData.notifications.enabled);
        setNotifyDiscordWebhookId(sData.notifications.discordWebhookId);
        setNotifyEmail(sData.notifications.email);
        setNotifyOnEmailFailure(sData.notifications.onEmailFailure);
        setNotifyOnQuotaWarning(sData.notifications.onQuotaWarning);
        setNotifyOnBackup(sData.notifications.onBackup);
      }
    }
    if (profileRes.ok) {
      const pData = await profileRes.json();
      const p = pData.profile as Profile;
      setProfile(p);
      setName(p.name || "");
      setAvatar(p.avatar || "");
      setPrefTheme(String(p.metadata?.theme || "dark"));
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingProfile(true);
    try {
      const res = await fetch("/api/auth/profile", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          avatar: avatar.trim() || null,
          metadata: {
            ...(profile?.metadata || {}),
            theme: prefTheme,
          },
        }),
      });
      if (res.status === 401) {
        router.replace("/login");
        return;
      }
      const json = await res.json();
      if (!res.ok) {
        toast({ title: "Profile update failed", description: json.error, variant: "error" });
        return;
      }
      setTheme(prefTheme === "light" ? "light" : "dark");
      toast({ title: "Profile updated", variant: "success" });
      load();
      router.refresh();
    } finally {
      setSavingProfile(false);
    }
  };

  const handleToggleHttps = async () => {
    if (!data) return;
    const next = !data.security.requireHttps;
    setTogglingHttps(true);
    try {
      const res = await fetch("/api/dashboard/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "toggle_https", enabled: next }),
      });
      if (res.ok) {
        toast({
          title: next ? "HTTPS enforcement enabled" : "HTTPS enforcement disabled",
          description: next
            ? "Production API calls and session cookies require HTTPS."
            : "HTTP requests are allowed in production.",
          variant: "success",
        });
        load();
      }
    } finally {
      setTogglingHttps(false);
    }
  };

  const handleToggleCors = async () => {
    if (!data) return;
    const next = !data.security.corsEnabled;
    setTogglingCors(true);
    try {
      const res = await fetch("/api/dashboard/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "toggle_cors", enabled: next }),
      });
      if (res.ok) {
        toast({
          title: next ? "API CORS enabled" : "API CORS disabled",
          description: next
            ? "Browsers can call /api/v1/* from external origins."
            : "Cross-origin browser requests to /api/v1/* are now blocked.",
          variant: "success",
        });
        load();
      }
    } finally {
      setTogglingCors(false);
    }
  };

  const handleImportBackup = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setImportingBackup(true);
    try {
      const text = await file.text();
      const json = JSON.parse(text);
      const res = await fetch("/api/dashboard/backup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          backup: json,
          passphrase: backupPassphrase.trim() || undefined,
        }),
      });
      const result = await res.json();
      if (!res.ok) {
        toast({
          title: "Backup import failed",
          description: result.error || `HTTP ${res.status}`,
          variant: "error",
        });
        return;
      }
      toast({
        title: "Backup imported successfully",
        description: `Restored ${result.imported?.applications ?? 0} apps, ${result.imported?.smtpAccounts ?? 0} SMTP accounts, ${result.imported?.discordWebhooks ?? 0} webhooks, ${result.imported?.emailTemplates ?? 0} templates.`,
        variant: "success",
      });
      load();
    } catch {
      toast({
        title: "Invalid backup file",
        description: "Please select a valid Mailhub JSON backup file.",
        variant: "error",
      });
    } finally {
      setImportingBackup(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const handleSaveAutoBackup = async () => {
    setSavingAutoBackup(true);
    try {
      const res = await fetch("/api/dashboard/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_auto_backup",
          enabled: autoBackupEnabled,
          email: autoBackupEmail,
          intervalHours: Number(autoBackupInterval),
        }),
      });
      const result = await res.json();
      if (!res.ok) {
        toast({
          title: "Could not save auto-backup settings",
          description: result.error || `HTTP ${res.status}`,
          variant: "error",
        });
        return;
      }
      toast({
        title: "Automated backup schedule saved",
        description: autoBackupEnabled
          ? `Sending encrypted backups to ${autoBackupEmail} every ${autoBackupInterval === "168" ? "7 days" : "24 hours"}.`
          : "Automated encrypted backups disabled.",
        variant: "success",
      });
      load();
    } finally {
      setSavingAutoBackup(false);
    }
  };

  const handleRunAutoBackupNow = async () => {
    setRunningAutoBackup(true);
    try {
      const res = await fetch("/api/dashboard/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "run_auto_backup" }),
      });
      const result = await res.json();
      if (!res.ok) {
        toast({
          title: "Automated backup failed",
          description: result.error || `HTTP ${res.status}`,
          variant: "error",
        });
        return;
      }
      toast({
        title: "Encrypted backup emailed",
        description: `Sent ${result.filename} to ${result.recipient}.`,
        variant: "success",
      });
      load();
    } finally {
      setRunningAutoBackup(false);
    }
  };

  const handleSaveNotifications = async () => {
    setSavingNotifications(true);
    try {
      const res = await fetch("/api/dashboard/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_notifications",
          enabled: notifyEnabled,
          discordWebhookId: notifyDiscordWebhookId,
          email: notifyEmail,
          onEmailFailure: notifyOnEmailFailure,
          onQuotaWarning: notifyOnQuotaWarning,
          onBackup: notifyOnBackup,
        }),
      });
      const result = await res.json();
      if (!res.ok) {
        toast({
          title: "Could not save notification settings",
          description: result.error || `HTTP ${res.status}`,
          variant: "error",
        });
        return;
      }
      toast({
        title: "Notification settings saved",
        description: notifyEnabled
          ? "Real-time alerts are active."
          : "External alert notifications disabled.",
        variant: "success",
      });
      load();
    } finally {
      setSavingNotifications(false);
    }
  };

  const handleTestNotification = async () => {
    setTestingNotification(true);
    try {
      const res = await fetch("/api/dashboard/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "test_notification" }),
      });
      const result = await res.json();
      if (!res.ok) {
        toast({
          title: "Test notification failed",
          description: result.error || `HTTP ${res.status}`,
          variant: "error",
        });
        return;
      }
      const channels = [
        result.sentDiscord ? "Discord" : null,
        result.sentEmail ? "Email" : null,
      ].filter(Boolean);
      toast({
        title: "Test notification sent",
        description: `Delivered via ${channels.join(" & ")}.`,
        variant: "success",
      });
    } finally {
      setTestingNotification(false);
    }
  };

  const handleProcessQueue = async () => {
    setRunningQueue(true);
    try {
      const res = await fetch("/api/dashboard/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "process_queue" }),
      });
      if (res.status === 401) {
        router.replace("/login");
        return;
      }
      const json = await res.json();
      if (res.ok) {
        toast({
          title: "Queue processed",
          description: `Processed ${json.processed} jobs (${json.accepted} accepted)`,
          variant: "success",
        });
        load();
      }
    } finally {
      setRunningQueue(false);
    }
  };

  return (
    <div className="space-y-6 max-w-3xl">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Settings & Profile</h1>
        <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
          Manage your profile via storage.subhanh.com, review security posture, and run queue jobs.
        </p>
      </div>

      {/* Profile Settings */}
      <Card className="p-5 space-y-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            {avatar ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={avatar}
                alt={name || "Avatar"}
                className="w-11 h-11 rounded-full object-cover border border-zinc-200 dark:border-zinc-800"
              />
            ) : (
              <div className="w-11 h-11 rounded-full bg-zinc-100 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 flex items-center justify-center">
                <User className="w-5 h-5 text-zinc-500" />
              </div>
            )}
            <div>
              <h2 className="text-sm font-semibold">Profile Settings</h2>
              <p className="text-xs text-zinc-500">{profile?.email || "—"}</p>
            </div>
          </div>
          {profile?.role && <Badge variant="info">Role: {profile.role}</Badge>}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs rounded-md border border-zinc-200 dark:border-zinc-800 bg-zinc-50/50 dark:bg-zinc-900/30 p-3">
          <div>
            <span className="text-zinc-500">UID:</span>{" "}
            <code className="text-zinc-800 dark:text-zinc-200">{profile?.uid || "-"}</code>
          </div>
          <div>
            <span className="text-zinc-500">Email:</span>{" "}
            <span className="font-medium">{profile?.email || "-"}</span>
          </div>
          <div>
            <span className="text-zinc-500">Created:</span>{" "}
            <span>{profile?.createdAt ? new Date(profile.createdAt).toLocaleDateString() : "-"}</span>
          </div>
          <div>
            <span className="text-zinc-500">Last Login:</span>{" "}
            <span>{profile?.lastLogin ? new Date(profile.lastLogin).toLocaleString() : "-"}</span>
          </div>
        </div>

        <form onSubmit={handleSaveProfile} className="space-y-3 max-w-md">
          <div>
            <Label>Display Name</Label>
            <Input
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Jane Doe"
            />
          </div>
          <div>
            <Label>Avatar URL</Label>
            <Input
              type="url"
              value={avatar}
              onChange={(e) => setAvatar(e.target.value)}
              placeholder="https://example.com/avatar.jpg"
            />
          </div>
          <div>
            <Label>Preferred Theme (Metadata Preference)</Label>
            <Select value={prefTheme} onChange={(e) => setPrefTheme(e.target.value)}>
              <option value="dark">Dark</option>
              <option value="light">Light</option>
            </Select>
          </div>
          <Button type="submit" loading={savingProfile}>
            Save Profile
          </Button>
        </form>
      </Card>

      {/* Security Configuration */}
      <Card className="p-5 space-y-4">
        <div className="flex items-center gap-2">
          <ShieldCheck className="w-4 h-4 text-emerald-500" />
          <h2 className="text-sm font-semibold">Access & Security Configuration</h2>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
          <div>
            <p className="text-zinc-500">Authentication Provider</p>
            <p className="font-medium mt-0.5">https://storage.subhanh.com</p>
          </div>
          <div>
            <p className="text-zinc-500">HTTPS Enforcement (Production)</p>
            <div className="mt-1 flex items-center gap-2">
              {data?.security.requireHttps ? (
                <Badge variant="success">Enforced</Badge>
              ) : (
                <Badge variant="warning">Disabled</Badge>
              )}
              <Button
                variant="outline"
                size="sm"
                onClick={handleToggleHttps}
                loading={togglingHttps}
              >
                {data?.security.requireHttps ? "Turn Off" : "Turn On"}
              </Button>
            </div>
          </div>
          <div className="sm:col-span-2">
            <p className="text-zinc-500">Environment SMTP Sync</p>
            <p className="font-medium mt-0.5">
              {data?.security.smtpEnvEnabled
                ? `Enabled (${data.security.smtpEnvHost} · From: ${data.security.smtpEnvFrom})`
                : "Disabled"}
            </p>
          </div>
        </div>
      </Card>

      {/* API CORS Toggle */}
      <Card className="p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold">API CORS (Browser Requests)</h2>
            {data?.security.corsEnabled ? (
              <Badge variant="success">Enabled</Badge>
            ) : (
              <Badge variant="error">Disabled</Badge>
            )}
          </div>
          <p className="text-xs text-zinc-500 mt-0.5">
            Allow external browser pages (like API testers) to call <code>/api/v1/*</code>. Turn off in production if only backend servers call your API.
          </p>
        </div>
        <Button
          variant={data?.security.corsEnabled ? "outline" : "primary"}
          size="sm"
          onClick={handleToggleCors}
          loading={togglingCors}
        >
          {data?.security.corsEnabled ? "Turn Off CORS" : "Turn On CORS"}
        </Button>
      </Card>

      {/* Complete Backup */}
      <Card className="p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h2 className="text-sm font-semibold">Complete Encrypted Platform Backup</h2>
            <p className="text-xs text-zinc-500 mt-0.5">
              Export or restore an AES-256-GCM encrypted backup of all SMTP accounts, Discord webhooks, applications, API keys, templates, blocklist, settings, and logs.
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              className="hidden"
              onChange={handleImportBackup}
            />
            <Button
              variant="outline"
              size="sm"
              loading={importingBackup}
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload className="w-3.5 h-3.5" />
              Import Backup
            </Button>
            <a
              href={
                backupPassphrase.trim()
                  ? `/api/dashboard/backup?passphrase=${encodeURIComponent(backupPassphrase.trim())}`
                  : "/api/dashboard/backup"
              }
            >
              <Button variant="outline" size="sm">
                <Download className="w-3.5 h-3.5" />
                Export Encrypted Backup
              </Button>
            </a>
          </div>
        </div>
        <div className="max-w-sm">
          <Label>Backup Passphrase (optional — defaults to server ENCRYPTION_KEY)</Label>
          <Input
            type="password"
            placeholder="Enter passphrase to encrypt/decrypt backup..."
            value={backupPassphrase}
            onChange={(e) => setBackupPassphrase(e.target.value)}
          />
        </div>

        <div className="pt-4 border-t border-zinc-200 dark:border-zinc-800/80 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-semibold flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5 text-zinc-500" />
                Automated Encrypted Backups (via Email)
              </h3>
              <p className="text-xs text-zinc-500 mt-0.5">
                Automatically generate an AES-256-GCM encrypted backup and email it as an attachment on a schedule.
                {data?.autoBackup?.lastRun
                  ? ` Last sent: ${new Date(data.autoBackup.lastRun).toLocaleString()}.`
                  : " Never sent automatically yet."}
              </p>
            </div>
            <label className="inline-flex items-center gap-2 text-xs font-medium text-zinc-700 dark:text-zinc-300 cursor-pointer shrink-0">
              <input
                type="checkbox"
                checked={autoBackupEnabled}
                onChange={(e) => setAutoBackupEnabled(e.target.checked)}
                className="h-4 w-4 rounded border-zinc-300 accent-zinc-900"
              />
              Enable automatic backups
            </label>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <Label>Destination Email</Label>
              <Input
                type="email"
                placeholder="backups@yourdomain.com"
                value={autoBackupEmail}
                onChange={(e) => setAutoBackupEmail(e.target.value)}
              />
            </div>
            <div>
              <Label>Schedule Frequency</Label>
              <Select
                value={autoBackupInterval}
                onChange={(e) => setAutoBackupInterval(e.target.value)}
              >
                <option value="24">Every 24 hours (Daily)</option>
                <option value="168">Every 7 days (Weekly)</option>
              </Select>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={handleSaveAutoBackup}
              loading={savingAutoBackup}
            >
              Save Schedule
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={handleRunAutoBackupNow}
              loading={runningAutoBackup}
              disabled={!autoBackupEmail.trim()}
            >
              <Mail className="w-3.5 h-3.5" />
              Send Backup Now
            </Button>
          </div>
        </div>
      </Card>

      {/* Failure & Alert Notifications */}
      <Card className="p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold flex items-center gap-1.5">
              <Bell className="w-4 h-4 text-zinc-500" />
              Failure & Alert Notifications
            </h2>
            <p className="text-xs text-zinc-500 mt-0.5">
              Receive real-time alerts in Discord or by Email when deliveries fail, SMTP quotas run low, or backups complete.
            </p>
          </div>
          <label className="inline-flex items-center gap-2 text-xs font-medium text-zinc-700 dark:text-zinc-300 cursor-pointer shrink-0">
            <input
              type="checkbox"
              checked={notifyEnabled}
              onChange={(e) => setNotifyEnabled(e.target.checked)}
              className="h-4 w-4 rounded border-zinc-300 accent-zinc-900"
            />
            Enable external alerts
          </label>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <Label>Discord Webhook (optional)</Label>
            <Select
              value={notifyDiscordWebhookId}
              onChange={(e) => setNotifyDiscordWebhookId(e.target.value)}
            >
              <option value="">None</option>
              {(data?.discordWebhooks || []).map((wh) => (
                <option key={wh.id} value={wh.id}>
                  {wh.name}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <Label>Alert Email (optional)</Label>
            <Input
              type="email"
              placeholder="alerts@yourdomain.com"
              value={notifyEmail}
              onChange={(e) => setNotifyEmail(e.target.value)}
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-4 text-xs text-zinc-700 dark:text-zinc-300">
          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={notifyOnEmailFailure}
              onChange={(e) => setNotifyOnEmailFailure(e.target.checked)}
              className="h-4 w-4 rounded border-zinc-300 accent-zinc-900"
            />
            Email delivery failures
          </label>
          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={notifyOnQuotaWarning}
              onChange={(e) => setNotifyOnQuotaWarning(e.target.checked)}
              className="h-4 w-4 rounded border-zinc-300 accent-zinc-900"
            />
            SMTP daily quota warnings
          </label>
          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={notifyOnBackup}
              onChange={(e) => setNotifyOnBackup(e.target.checked)}
              className="h-4 w-4 rounded border-zinc-300 accent-zinc-900"
            />
            Automated backup status
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={handleSaveNotifications}
            loading={savingNotifications}
          >
            Save Notification Settings
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={handleTestNotification}
            loading={testingNotification}
            disabled={!notifyDiscordWebhookId && !notifyEmail.trim()}
          >
            <Bell className="w-3.5 h-3.5" />
            Send Test Alert
          </Button>
        </div>
      </Card>

      {/* Queue Controls */}
      <Card className="p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-sm font-semibold">Persistent Job Queue</h2>
          <p className="text-xs text-zinc-500 mt-0.5">
            {data?.queue.pendingJobs ?? 0} pending / retrying jobs · {data?.queue.failedJobs ?? 0} failed jobs
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={handleProcessQueue} loading={runningQueue}>
          <Play className="w-3.5 h-3.5" />
          Process Queue Now
        </Button>
      </Card>
    </div>
  );
}
