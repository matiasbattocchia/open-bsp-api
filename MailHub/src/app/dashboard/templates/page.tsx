"use client";

import React, { useEffect, useState } from "react";
import { FileCode2, Plus, Eye, Edit3, Trash2 } from "lucide-react";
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

interface EmailTemplate {
  id: string;
  name: string;
  slug: string;
  category: "verification" | "password_reset" | "welcome" | "notification" | "custom";
  description: string | null;
  subject: string;
  htmlContent: string;
  textContent: string | null;
  variables: string[];
  updatedAt: string;
}

const emptyForm = {
  name: "",
  slug: "",
  category: "custom" as EmailTemplate["category"],
  description: "",
  subject: "",
  htmlContent: "<p>Hi {{name}},</p>\n<p>Welcome to {{website_name}}!</p>",
  textContent: "Hi {{name}},\n\nWelcome to {{website_name}}!",
};

export default function TemplatesPage() {
  const { toast } = useToast();
  const [templates, setTemplates] = useState<EmailTemplate[]>([]);
  const [loading, setLoading] = useState(true);

  const [modalOpen, setModalOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState(emptyForm);
  const [saving, setSaving] = useState(false);

  const [previewTpl, setPreviewTpl] = useState<EmailTemplate | null>(null);
  const [previewVars, setPreviewVars] = useState<Record<string, string>>({});

  const [deleteTarget, setDeleteTarget] = useState<EmailTemplate | null>(null);
  const [deleting, setDeleting] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/dashboard/templates");
      if (res.ok) {
        const d = await res.json();
        setTemplates(d.templates || []);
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

  const openEdit = (tpl: EmailTemplate) => {
    setEditingId(tpl.id);
    setForm({
      name: tpl.name,
      slug: tpl.slug,
      category: tpl.category,
      description: tpl.description || "",
      subject: tpl.subject,
      htmlContent: tpl.htmlContent,
      textContent: tpl.textContent || "",
    });
    setModalOpen(true);
  };

  const openPreview = (tpl: EmailTemplate) => {
    const initial: Record<string, string> = {};
    for (const v of tpl.variables) {
      initial[v] =
        v === "name"
          ? "Alex"
          : v === "email"
          ? "alex@example.com"
          : v === "verification_code"
          ? "482910"
          : v === "website_name"
          ? "Acme App"
          : v === "reset_link"
          ? "https://acme.app/reset?token=abc123"
          : `Sample ${v}`;
    }
    setPreviewVars(initial);
    setPreviewTpl(tpl);
  };

  const renderPreview = (str: string) =>
    str.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_m, k) => previewVars[k] ?? `{{${k}}}`);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const url = editingId
        ? `/api/dashboard/templates/${editingId}`
        : "/api/dashboard/templates";
      const method = editingId ? "PATCH" : "POST";
      const res = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(form),
      });
      const data = await res.json();
      if (!res.ok) {
        toast({ title: "Error saving template", description: data.error, variant: "error" });
        return;
      }
      toast({ title: editingId ? "Template updated" : "Template created", variant: "success" });
      setModalOpen(false);
      load();
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await fetch(`/api/dashboard/templates/${deleteTarget.id}`, { method: "DELETE" });
      toast({ title: "Template deleted", variant: "success" });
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
          <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Email Templates</h1>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
            Reusable HTML & plain text templates with dynamic <code className="text-zinc-700 dark:text-zinc-300">{"{{variable}}"}</code> placeholders.
          </p>
        </div>
        <Button onClick={openCreate}>
          <Plus className="w-4 h-4" />
          New Template
        </Button>
      </div>

      {!loading && templates.length === 0 ? (
        <EmptyState
          icon={FileCode2}
          title="No templates yet"
          description="Create reusable templates for verification codes, password resets, and notifications."
          action={<Button onClick={openCreate}>New Template</Button>}
        />
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {templates.map((tpl) => (
            <Card key={tpl.id} className="p-5 flex flex-col justify-between gap-4">
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold">{tpl.name}</h3>
                  <Badge>{tpl.category.replace("_", " ")}</Badge>
                </div>
                <p className="text-xs text-zinc-500">
                  Slug: <code className="text-zinc-700 dark:text-zinc-300">{tpl.slug}</code>
                </p>
                {tpl.description && <p className="text-xs text-zinc-500">{tpl.description}</p>}
                <p className="text-xs text-zinc-600 dark:text-zinc-400 truncate">
                  Subject: {tpl.subject}
                </p>
                {tpl.variables.length > 0 && (
                  <div className="flex flex-wrap gap-1 pt-1">
                    {tpl.variables.map((v) => (
                      <Badge key={v} variant="info">{`{{${v}}}`}</Badge>
                    ))}
                  </div>
                )}
              </div>

              <div className="flex items-center justify-between border-t border-zinc-200 dark:border-zinc-800 pt-3">
                <CopyButton text={tpl.slug} label="Copy Slug" />
                <div className="flex items-center gap-1">
                  <Button variant="ghost" size="sm" onClick={() => openPreview(tpl)}>
                    <Eye className="w-3.5 h-3.5" />
                    Preview
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => openEdit(tpl)}>
                    <Edit3 className="w-3.5 h-3.5" />
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => setDeleteTarget(tpl)}>
                    <Trash2 className="w-3.5 h-3.5 text-red-500" />
                  </Button>
                </div>
              </div>
            </Card>
          ))}
        </div>
      )}

      {/* Create/Edit Modal */}
      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={editingId ? "Edit Template" : "Create Template"}
        maxWidth="max-w-2xl"
      >
        <form onSubmit={handleSave} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <Label>Template Name</Label>
              <Input
                required
                placeholder="Order Confirmation"
                value={form.name}
                onChange={(e) => {
                  const name = e.target.value;
                  setForm((prev) => ({
                    ...prev,
                    name,
                    slug: editingId
                      ? prev.slug
                      : name
                          .toLowerCase()
                          .replace(/[^a-z0-9]+/g, "-")
                          .replace(/^-|-$/g, ""),
                  }));
                }}
              />
            </div>
            <div>
              <Label>Slug</Label>
              <Input
                required
                placeholder="order-confirmation"
                value={form.slug}
                onChange={(e) => setForm({ ...form, slug: e.target.value })}
              />
            </div>
            <div>
              <Label>Category</Label>
              <Select
                value={form.category}
                onChange={(e) =>
                  setForm({ ...form, category: e.target.value as EmailTemplate["category"] })
                }
              >
                <option value="verification">Verification</option>
                <option value="password_reset">Password Reset</option>
                <option value="welcome">Welcome</option>
                <option value="notification">Notification</option>
                <option value="custom">Custom</option>
              </Select>
            </div>
          </div>

          <div>
            <Label>Subject Line</Label>
            <Input
              required
              placeholder="Verify your email for {{website_name}}"
              value={form.subject}
              onChange={(e) => setForm({ ...form, subject: e.target.value })}
            />
          </div>

          <div>
            <Label>HTML Content</Label>
            <Textarea
              required
              rows={8}
              className="font-mono text-xs"
              value={form.htmlContent}
              onChange={(e) => setForm({ ...form, htmlContent: e.target.value })}
            />
          </div>

          <div>
            <Label>Plain Text Content (Optional)</Label>
            <Textarea
              rows={4}
              className="font-mono text-xs"
              value={form.textContent}
              onChange={(e) => setForm({ ...form, textContent: e.target.value })}
            />
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setModalOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={saving}>
              {editingId ? "Save Changes" : "Create Template"}
            </Button>
          </div>
        </form>
      </Modal>

      {/* Live Preview Modal */}
      <Modal
        open={Boolean(previewTpl)}
        onClose={() => setPreviewTpl(null)}
        title={previewTpl ? `Preview: ${previewTpl.name}` : ""}
        maxWidth="max-w-2xl"
      >
        {previewTpl && (
          <div className="space-y-4">
            {previewTpl.variables.length > 0 && (
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                {previewTpl.variables.map((v) => (
                  <div key={v}>
                    <Label>{v}</Label>
                    <Input
                      value={previewVars[v] || ""}
                      onChange={(e) =>
                        setPreviewVars((prev) => ({ ...prev, [v]: e.target.value }))
                      }
                    />
                  </div>
                ))}
              </div>
            )}
            <div className="rounded-md border border-zinc-200 dark:border-zinc-800 p-3 text-xs">
              <span className="text-zinc-500">Subject: </span>
              <span className="font-medium">{renderPreview(previewTpl.subject)}</span>
            </div>
            <div
              className="rounded-md border border-zinc-200 dark:border-zinc-800 bg-white text-zinc-900 p-4 overflow-auto max-h-96"
              dangerouslySetInnerHTML={{ __html: renderPreview(previewTpl.htmlContent) }}
            />
          </div>
        )}
      </Modal>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        onConfirm={handleDelete}
        loading={deleting}
        title="Delete Template"
        description={`Delete "${deleteTarget?.name}"? API requests referencing this template will return 404.`}
        confirmLabel="Delete"
      />
    </div>
  );
}
