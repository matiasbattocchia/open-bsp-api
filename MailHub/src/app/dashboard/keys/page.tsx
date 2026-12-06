"use client";

import React, { useEffect, useState } from "react";
import { KeyRound, Plus, RefreshCw, Ban, Trash2, AlertTriangle } from "lucide-react";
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
} from "@/components/ui/primitives";
import { useToast } from "@/components/providers";

interface ApiKeyItem {
  id: string;
  applicationId: string;
  name: string;
  keyPrefix: string;
  last4: string;
  permissions: string[];
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  application: { id: string; name: string; isActive: boolean };
}

interface AppOption {
  id: string;
  name: string;
}

const ALL_PERMISSIONS = [
  { id: "mail:send", label: "mail:send (Send & schedule emails)" },
  { id: "mail:read", label: "mail:read (Read email logs & status)" },
  { id: "templates:read", label: "templates:read (List email templates)" },
  { id: "discord:send", label: "discord:send (Send Discord webhook messages)" },
  { id: "discord:status", label: "discord:status (List assigned webhooks & message status)" },
];

export default function ApiKeysPage() {
  const { toast } = useToast();
  const [keys, setKeys] = useState<ApiKeyItem[]>([]);
  const [apps, setApps] = useState<AppOption[]>([]);
  const [loading, setLoading] = useState(true);

  const [createOpen, setCreateOpen] = useState(false);
  const [form, setForm] = useState({
    applicationId: "",
    name: "",
    permissions: ["mail:send", "mail:read", "templates:read"],
    expiresAt: "",
  });
  const [creating, setCreating] = useState(false);

  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ApiKeyItem | null>(null);
  const [deleting, setDeleting] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const [keysRes, appsRes] = await Promise.all([
        fetch("/api/dashboard/keys"),
        fetch("/api/dashboard/applications"),
      ]);
      if (keysRes.ok) {
        const d = await keysRes.json();
        setKeys(d.keys || []);
      }
      if (appsRes.ok) {
        const d = await appsRes.json();
        const list = d.applications || [];
        setApps(list);
        if (list.length > 0 && !form.applicationId) {
          setForm((prev) => ({ ...prev, applicationId: list[0].id }));
        }
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const togglePerm = (perm: string) => {
    setForm((prev) => ({
      ...prev,
      permissions: prev.permissions.includes(perm)
        ? prev.permissions.filter((p) => p !== perm)
        : [...prev.permissions, perm],
    }));
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (form.permissions.length === 0) {
      toast({ title: "Select at least one permission", variant: "error" });
      return;
    }
    setCreating(true);
    try {
      const res = await fetch("/api/dashboard/keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          applicationId: form.applicationId,
          name: form.name,
          permissions: form.permissions,
          expiresAt: form.expiresAt ? new Date(form.expiresAt).toISOString() : null,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        toast({ title: "Failed to create key", description: data.error, variant: "error" });
        return;
      }
      setCreateOpen(false);
      setRevealedKey(data.rawKey);
      setForm((prev) => ({ ...prev, name: "", expiresAt: "" }));
      load();
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async (k: ApiKeyItem) => {
    await fetch(`/api/dashboard/keys/${k.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "revoke" }),
    });
    toast({ title: "API key revoked", variant: "success" });
    load();
  };

  const handleRegenerate = async (k: ApiKeyItem) => {
    const res = await fetch(`/api/dashboard/keys/${k.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "regenerate" }),
    });
    const data = await res.json();
    if (res.ok && data.rawKey) {
      setRevealedKey(data.rawKey);
      toast({ title: "API key regenerated", description: "Old key has been revoked.", variant: "success" });
      load();
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await fetch(`/api/dashboard/keys/${deleteTarget.id}`, { method: "DELETE" });
      toast({ title: "API key deleted", variant: "success" });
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
          <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">API Keys</h1>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
            Keys are SHA-256 hashed at rest. Keep API keys strictly on your backend servers.
          </p>
        </div>
        <Button onClick={() => setCreateOpen(true)} disabled={apps.length === 0}>
          <Plus className="w-4 h-4" />
          Create API Key
        </Button>
      </div>

      {!loading && keys.length === 0 ? (
        <EmptyState
          icon={KeyRound}
          title="No API keys yet"
          description={
            apps.length === 0
              ? "Register an Application first, then generate an API key for it."
              : "Generate a Bearer API key to start sending emails from your backend."
          }
          action={
            apps.length > 0 ? (
              <Button onClick={() => setCreateOpen(true)}>Create API Key</Button>
            ) : undefined
          }
        />
      ) : (
        <Card className="overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/50 text-zinc-500">
                <tr>
                  <th className="px-4 py-3 font-medium">Name</th>
                  <th className="px-4 py-3 font-medium">Key</th>
                  <th className="px-4 py-3 font-medium">Application</th>
                  <th className="px-4 py-3 font-medium">Permissions</th>
                  <th className="px-4 py-3 font-medium">Status</th>
                  <th className="px-4 py-3 font-medium">Last Used</th>
                  <th className="px-4 py-3 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
                {keys.map((k) => {
                  const expired = k.expiresAt && new Date(k.expiresAt) <= new Date();
                  return (
                    <tr key={k.id} className="hover:bg-zinc-50/50 dark:hover:bg-zinc-900/30">
                      <td className="px-4 py-3 font-medium text-zinc-900 dark:text-zinc-100">
                        {k.name}
                      </td>
                      <td className="px-4 py-3 font-mono text-zinc-600 dark:text-zinc-400">
                        {k.keyPrefix}••••{k.last4}
                      </td>
                      <td className="px-4 py-3">{k.application.name}</td>
                      <td className="px-4 py-3">
                        <div className="flex flex-wrap gap-1">
                          {k.permissions.map((p) => (
                            <Badge key={p}>{p}</Badge>
                          ))}
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        {k.revokedAt ? (
                          <Badge variant="error">Revoked</Badge>
                        ) : expired ? (
                          <Badge variant="warning">Expired</Badge>
                        ) : (
                          <Badge variant="success">Active</Badge>
                        )}
                      </td>
                      <td className="px-4 py-3 text-zinc-500">
                        {k.lastUsedAt ? new Date(k.lastUsedAt).toLocaleDateString() : "Never"}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center gap-1">
                          {!k.revokedAt && (
                            <>
                              <Button
                                variant="ghost"
                                size="sm"
                                title="Regenerate key"
                                onClick={() => handleRegenerate(k)}
                              >
                                <RefreshCw className="w-3.5 h-3.5" />
                              </Button>
                              <Button
                                variant="ghost"
                                size="sm"
                                title="Revoke key"
                                onClick={() => handleRevoke(k)}
                              >
                                <Ban className="w-3.5 h-3.5 text-amber-500" />
                              </Button>
                            </>
                          )}
                          <Button
                            variant="ghost"
                            size="sm"
                            title="Delete key"
                            onClick={() => setDeleteTarget(k)}
                          >
                            <Trash2 className="w-3.5 h-3.5 text-red-500" />
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {/* Create Key Modal */}
      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Create API Key"
        description="The full key is shown only once after creation."
      >
        <form onSubmit={handleCreate} className="space-y-4">
          <div>
            <Label>Application</Label>
            <Select
              value={form.applicationId}
              onChange={(e) => setForm({ ...form, applicationId: e.target.value })}
            >
              {apps.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <Label>Key Name</Label>
            <Input
              required
              placeholder="Production Backend"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
          </div>
          <div>
            <Label>Permissions</Label>
            <div className="space-y-2 rounded-md border border-zinc-200 dark:border-zinc-800 p-3 text-xs">
              {ALL_PERMISSIONS.map((perm) => (
                <label key={perm.id} className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={form.permissions.includes(perm.id)}
                    onChange={() => togglePerm(perm.id)}
                  />
                  <span>{perm.label}</span>
                </label>
              ))}
            </div>
          </div>
          <div>
            <Label>Optional Expiration Date</Label>
            <Input
              type="date"
              value={form.expiresAt}
              onChange={(e) => setForm({ ...form, expiresAt: e.target.value })}
            />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={creating}>
              Generate Key
            </Button>
          </div>
        </form>
      </Modal>

      {/* One-time Key Reveal Modal */}
      <Modal
        open={Boolean(revealedKey)}
        onClose={() => setRevealedKey(null)}
        title="Copy Your API Key"
        description="This is the only time your complete API key will be displayed."
      >
        <div className="space-y-4">
          <div className="flex items-start gap-2.5 rounded-md bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 p-3 text-xs text-amber-800 dark:text-amber-300">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>
              Store this key securely in your backend environment variables. It cannot be retrieved again once you close this dialog.
            </span>
          </div>
          <div className="flex items-center justify-between gap-2 rounded-md border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900 px-3 py-2.5">
            <code className="text-xs break-all select-all">{revealedKey}</code>
            {revealedKey && <CopyButton text={revealedKey} label="Copy" />}
          </div>
          <div className="flex justify-end">
            <Button onClick={() => setRevealedKey(null)}>Done</Button>
          </div>
        </div>
      </Modal>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        onConfirm={handleDelete}
        loading={deleting}
        title="Delete API Key"
        description={`Permanently delete "${deleteTarget?.name}"? Any application using this key will immediately receive 401 Unauthorized.`}
        confirmLabel="Delete"
      />
    </div>
  );
}
