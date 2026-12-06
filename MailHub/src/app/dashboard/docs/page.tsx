"use client";

import React, { useEffect, useState } from "react";
import { Play } from "lucide-react";
import { Badge, Button, Card, CopyButton, Input, Label, Textarea } from "@/components/ui/primitives";

type LangTab = "js" | "curl" | "python" | "php";

export default function DocsPage() {
  const [lang, setLang] = useState<LangTab>("js");
  const [testKey, setTestKey] = useState("");
  const [testTo, setTestTo] = useState("");
  const [testSubject, setTestSubject] = useState("Hello from Mailhub");
  const [testHtml, setTestHtml] = useState("<h1>Welcome!</h1><p>Sent via Mailhub SMTP gateway.</p>");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);

  const [origin, setOrigin] = useState("https://mydomain.com");

  useEffect(() => {
    setOrigin(window.location.origin);
  }, []);

  const snippets: Record<LangTab, string> = {
    js: `await fetch("${origin}/api/v1/emails/send", {
  method: "POST",
  headers: {
    "Authorization": "Bearer YOUR_API_KEY",
    "Content-Type": "application/json"
  },
  body: JSON.stringify({
    to: "user@example.com",
    subject: "Welcome!",
    html: "<h1>Welcome to our website!</h1>"
  })
});`,
    curl: `curl -X POST "${origin}/api/v1/emails/send" \\
  -H "Authorization: Bearer YOUR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "to": "user@example.com",
    "subject": "Welcome!",
    "html": "<h1>Welcome to our website!</h1>"
  }'`,
    python: `import requests

response = requests.post(
    "${origin}/api/v1/emails/send",
    headers={
        "Authorization": "Bearer YOUR_API_KEY",
        "Content-Type": "application/json",
    },
    json={
        "to": "user@example.com",
        "subject": "Welcome!",
        "html": "<h1>Welcome to our website!</h1>",
    },
)
print(response.json())`,
    php: `<?php
$ch = curl_init("${origin}/api/v1/emails/send");
curl_setopt_array($ch, [
    CURLOPT_RETURNTRANSFER => true,
    CURLOPT_POST => true,
    CURLOPT_HTTPHEADER => [
        "Authorization: Bearer YOUR_API_KEY",
        "Content-Type: application/json"
    ],
    CURLOPT_POSTFIELDS => json_encode([
        "to" => "user@example.com",
        "subject" => "Welcome!",
        "html" => "<h1>Welcome to our website!</h1>"
    ])
]);
$result = curl_exec($ch);
curl_close($ch);`,
  };

  const runLiveTest = async (e: React.FormEvent) => {
    e.preventDefault();
    setTesting(true);
    setTestResult(null);
    try {
      const res = await fetch("/api/v1/emails/send", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${testKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          to: testTo,
          subject: testSubject,
          html: testHtml,
        }),
      });
      const json = await res.json();
      setTestResult(JSON.stringify({ status: res.status, body: json }, null, 2));
    } catch (err) {
      setTestResult(String(err));
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="space-y-8 max-w-4xl">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">API Documentation</h1>
        <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
          Integrate Mailhub into any backend using standard HTTP + Bearer API keys.
        </p>
      </div>

      {/* Authentication */}
      <Card className="p-5 space-y-3">
        <h2 className="text-sm font-semibold">Authentication</h2>
        <p className="text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed">
          All requests to <code className="text-zinc-900 dark:text-zinc-100">/api/v1/*</code> must include an{" "}
          <code>Authorization: Bearer YOUR_API_KEY</code> header. Never expose API keys in public client-side JavaScript.
        </p>
      </Card>

      {/* Code Examples */}
      <Card className="overflow-hidden">
        <div className="flex items-center justify-between px-4 py-2.5 border-b border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/50">
          <div className="flex items-center gap-1">
            {(["js", "curl", "python", "php"] as LangTab[]).map((t) => (
              <button
                key={t}
                onClick={() => setLang(t)}
                className={`px-2.5 py-1 text-xs font-medium rounded cursor-pointer uppercase ${lang === t
                    ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
                    : "text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200"
                  }`}
              >
                {t}
              </button>
            ))}
          </div>
          <CopyButton text={snippets[lang]} label="Copy" />
        </div>
        <pre className="p-4 text-xs overflow-x-auto bg-zinc-950 text-zinc-100 leading-relaxed">
          <code>{snippets[lang]}</code>
        </pre>
      </Card>

      {/* Endpoints Reference */}
      <div className="space-y-3">
        <h2 className="text-sm font-semibold">Available Endpoints</h2>
        {[
          {
            method: "POST",
            path: "/api/v1/emails/send",
            perm: "mail:send",
            desc: "Send an email immediately or schedule it via scheduledAt (ISO 8601). Supports html, text, cc, bcc, replyTo, attachments, and Idempotency-Key.",
          },
          {
            method: "POST",
            path: "/api/v1/emails/template",
            perm: "mail:send",
            desc: "Send an email using a saved templateId or templateSlug and dynamic variables object.",
          },
          {
            method: "POST",
            path: "/api/v1/emails/batch",
            perm: "mail:send",
            desc: "Queue up to 100 recipients with per-recipient template variables. Handled by the persistent job worker with 480/day SMTP auto-switching.",
          },
          {
            method: "GET",
            path: "/api/v1/emails",
            perm: "mail:read",
            desc: "List emails sent by your application with ?status=, ?limit=, and ?offset= pagination.",
          },
          {
            method: "GET",
            path: "/api/v1/emails/:id",
            perm: "mail:read",
            desc: "Retrieve detailed status, SMTP acceptance state, messageId, and retry count for a specific email.",
          },
          {
            method: "GET",
            path: "/api/v1/status",
            perm: "any valid key",
            desc: "Check gateway health, application daily quota usage, SMTP status, and pending queue count.",
          },
        ].map((ep) => (
          <Card key={ep.path} className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <Badge variant={ep.method === "POST" ? "info" : "default"}>{ep.method}</Badge>
                <code className="text-xs font-semibold">{ep.path}</code>
              </div>
              <p className="text-xs text-zinc-500">{ep.desc}</p>
            </div>
            <Badge className="self-start sm:self-center shrink-0">{ep.perm}</Badge>
          </Card>
        ))}
      </div>

      {/* Interactive Tester */}
      <Card className="p-5 space-y-4">
        <div>
          <h2 className="text-sm font-semibold">Interactive API Tester</h2>
          <p className="text-xs text-zinc-500">
            Test <code>POST /api/v1/emails/send</code> directly from your browser using one of your API keys.
          </p>
        </div>
        <form onSubmit={runLiveTest} className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <Label>Bearer API Key</Label>
              <Input
                required
                placeholder="mk_live_..."
                value={testKey}
                onChange={(e) => setTestKey(e.target.value)}
              />
            </div>
            <div>
              <Label>Recipient (to)</Label>
              <Input
                required
                type="email"
                placeholder="recipient@example.com"
                value={testTo}
                onChange={(e) => setTestTo(e.target.value)}
              />
            </div>
          </div>
          <div>
            <Label>Subject</Label>
            <Input
              required
              value={testSubject}
              onChange={(e) => setTestSubject(e.target.value)}
            />
          </div>
          <div>
            <Label>HTML Body</Label>
            <Textarea
              rows={3}
              className="font-mono text-xs"
              value={testHtml}
              onChange={(e) => setTestHtml(e.target.value)}
            />
          </div>
          <Button type="submit" loading={testing}>
            <Play className="w-3.5 h-3.5" />
            Send Test Request
          </Button>
        </form>
        {testResult && (
          <pre className="p-3 rounded-md bg-zinc-950 text-zinc-100 text-xs overflow-x-auto">
            {testResult}
          </pre>
        )}
      </Card>

      {/* Discord Webhooks API */}
      <div className="space-y-4 pt-4 border-t border-zinc-200 dark:border-zinc-800">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">Discord Webhooks API</h2>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
            Send plain or rich-embed Discord messages using the same Bearer API key (requires{" "}
            <code>discord:send</code> / <code>discord:status</code> permissions).
          </p>
        </div>

        <Card className="overflow-hidden">
          <div className="flex items-center justify-between px-4 py-2.5 border-b border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/50">
            <span className="text-xs font-medium">Send Discord Embed ({lang.toUpperCase()})</span>
            <CopyButton
              text={
                lang === "js"
                  ? `await fetch("${origin}/api/v1/discord/send", {\n  method: "POST",\n  headers: {\n    "Authorization": "Bearer YOUR_API_KEY",\n    "Content-Type": "application/json"\n  },\n  body: JSON.stringify({\n    webhookId: "wh_123456",\n    username: "Website Notifications",\n    embeds: [{\n      title: "New Registration",\n      description: "A new user has joined the website.",\n      color: 5763719\n    }]\n  })\n});`
                  : lang === "curl"
                    ? `curl -X POST "${origin}/api/v1/discord/send" \\\n  -H "Authorization: Bearer YOUR_API_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '{"webhookId":"wh_123456","content":"A new user has registered!"}'`
                    : lang === "python"
                      ? `import requests\n\nrequests.post(\n    "${origin}/api/v1/discord/send",\n    headers={"Authorization": "Bearer YOUR_API_KEY"},\n    json={"webhookId": "wh_123456", "content": "A new user has registered!"}\n)`
                      : `<?php\n$ch = curl_init("${origin}/api/v1/discord/send");\ncurl_setopt_array($ch, [\n  CURLOPT_RETURNTRANSFER => true,\n  CURLOPT_POST => true,\n  CURLOPT_HTTPHEADER => ["Authorization: Bearer YOUR_API_KEY", "Content-Type: application/json"],\n  CURLOPT_POSTFIELDS => json_encode(["webhookId" => "wh_123456", "content" => "A new user has registered!"])\n]);\ncurl_exec($ch);`
              }
              label="Copy"
            />
          </div>
          <pre className="p-4 text-xs overflow-x-auto bg-zinc-950 text-zinc-100 leading-relaxed">
            <code>
              {lang === "js"
                ? `await fetch("${origin}/api/v1/discord/send", {\n  method: "POST",\n  headers: {\n    "Authorization": "Bearer YOUR_API_KEY",\n    "Content-Type": "application/json"\n  },\n  body: JSON.stringify({\n    webhookId: "wh_123456",\n    username: "Website Notifications",\n    embeds: [{\n      title: "New Registration",\n      description: "A new user has joined the website.",\n      color: 5763719\n    }]\n  })\n});`
                : lang === "curl"
                  ? `curl -X POST "${origin}/api/v1/discord/send" \\\n  -H "Authorization: Bearer YOUR_API_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '{"webhookId":"wh_123456","content":"A new user has registered!"}'`
                  : lang === "python"
                    ? `import requests\n\nrequests.post(\n    "${origin}/api/v1/discord/send",\n    headers={"Authorization": "Bearer YOUR_API_KEY"},\n    json={"webhookId": "wh_123456", "content": "A new user has registered!"}\n)`
                    : `<?php\n$ch = curl_init("${origin}/api/v1/discord/send");\ncurl_setopt_array($ch, [\n  CURLOPT_RETURNTRANSFER => true,\n  CURLOPT_POST => true,\n  CURLOPT_HTTPHEADER => ["Authorization: Bearer YOUR_API_KEY", "Content-Type: application/json"],\n  CURLOPT_POSTFIELDS => json_encode(["webhookId" => "wh_123456", "content" => "A new user has registered!"])\n]);\ncurl_exec($ch);`}
            </code>
          </pre>
        </Card>

        <div className="space-y-3">
          {[
            {
              method: "POST",
              path: "/api/v1/discord/send",
              perm: "discord:send",
              desc: "Send plain text, custom username/avatar, rich embeds, and file attachments to an assigned Discord webhook.",
            },
            {
              method: "GET",
              path: "/api/v1/discord/webhooks",
              perm: "discord:status",
              desc: "List Discord webhooks assigned to your application (webhook URLs/tokens are never exposed).",
            },
            {
              method: "GET",
              path: "/api/v1/discord/messages/:id",
              perm: "discord:status",
              desc: "Check delivery status, response time, and error details for a sent Discord message.",
            },
            {
              method: "GET",
              path: "/api/v1/discord/status",
              perm: "discord:status",
              desc: "Check Discord gateway health, daily message usage, and assigned webhook counts.",
            },
          ].map((ep) => (
            <Card
              key={ep.path}
              className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
            >
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <Badge variant={ep.method === "POST" ? "info" : "default"}>{ep.method}</Badge>
                  <code className="text-xs font-semibold">{ep.path}</code>
                </div>
                <p className="text-xs text-zinc-500">{ep.desc}</p>
              </div>
              <Badge className="self-start sm:self-center shrink-0">{ep.perm}</Badge>
            </Card>
          ))}
        </div>
      </div>
    </div>
  );
}
