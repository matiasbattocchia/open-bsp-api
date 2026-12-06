'use client';

import React, { useEffect, useState } from 'react';
import { FileCode, ExternalLink, Copy, Check, Terminal, ShieldCheck } from 'lucide-react';
import { apiRequest } from '@/lib/api';

export default function ApiDocsPage() {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [oidcEnabled, setOidcEnabled] = useState(process.env.NEXT_PUBLIC_ENABLE_OIDC === 'true');

  useEffect(() => {
    apiRequest<{ enabled: boolean }>('/api/v1/settings/oidc')
      .then((res) => {
        if (typeof res.data?.enabled === 'boolean') {
          setOidcEnabled(res.data.enabled);
        }
      })
      .catch(() => {});
  }, []);

  const copySnippet = (text: string, key: string) => {
    navigator.clipboard.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 2000);
  };

  const sdkInstallCode = `npm install @my-auth/sdk`;

  const sdkUsageCode = `import { AuthClient } from "@my-auth/sdk";

// Initialize client with public Client ID
const auth = new AuthClient({
  issuer: "https://auth.subhanh.com/oidc",
  clientId: "my-website",
  redirectUri: "https://mywebsite.com/auth/callback",
});

// Trigger login with PKCE (redirects user to auth server)
await auth.login();`;

  const callbackCode = `// In your /auth/callback route:
import { AuthClient } from "@my-auth/sdk";

const auth = new AuthClient({
  issuer: "https://auth.subhanh.com/oidc",
  clientId: "my-website",
  redirectUri: "https://mywebsite.com/auth/callback",
});

// Exchanges authorization code with PKCE code_verifier
const { tokens, user } = await auth.handleCallback();

console.log("Logged in user:", user);
// tokens.access_token, tokens.id_token, tokens.refresh_token`;

  const restExamples = [
    {
      key: 'rest-register',
      title: '1. Register a New User',
      description: 'No auth required. Sends a verification email automatically.',
      code: `fetch("https://auth.subhanh.com/auth/register", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    email: "user@example.com",
    password: "secure123",
    name: "John Doe",
    metadata: { plan: "free", source: "mywebsite" }
  })
})
  .then(r => r.json())
  .then(console.log);
// -> { success: true, uid: "...", email: "...", message: "Account created." }`,
    },
    {
      key: 'rest-login',
      title: '2. Login - Get Token (2FA Required If Enabled)',
      description:
        'Requires verified email. If the user has 2FA enabled (Email OTP or Authenticator App), login returns 403 { requires2FA: true, challengeToken, methods } and 2FA verification via POST /auth/2fa/verify is required before a token is issued.',
      code: `const res = await fetch("https://auth.subhanh.com/auth/login", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    email: "user@example.com",
    password: "secure123"
  })
});
const data = await res.json();

if (data.requires2FA) {
  // User has 2FA enabled -> 2FA is required!
  // data.methods = { totp: boolean, email: boolean, recovery: true }
  const code = prompt("Enter 6-digit 2FA code or recovery code:");
  const verifyRes = await fetch("https://auth.subhanh.com/auth/2fa/verify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      challengeToken: data.challengeToken,
      code
    })
  });
  const verified = await verifyRes.json();
  localStorage.setItem("token", verified.token);
} else {
  localStorage.setItem("token", data.token);
}`,
    },
    {
      key: 'rest-me',
      title: '3. Get My Profile',
      description: 'Fetch the authenticated user profile using your JWT token.',
      code: `const token = localStorage.getItem("token");

fetch("https://auth.subhanh.com/auth/me", {
  headers: { "Authorization": "Bearer " + token }
})
  .then(r => r.json())
  .then(data => console.log(data.profile));`,
    },
    {
      key: 'rest-update-me',
      title: '4. Update My Profile',
      description: 'Update display name, avatar URL, and custom metadata.',
      code: `const token = localStorage.getItem("token");

fetch("https://auth.subhanh.com/auth/me", {
  method: "PUT",
  headers: {
    "Authorization": "Bearer " + token,
    "Content-Type": "application/json"
  },
  body: JSON.stringify({
    name: "Jane Doe",
    avatar: "https://example.com/avatar.jpg",
    metadata: { plan: "pro", theme: "dark" }
  })
})
  .then(r => r.json())
  .then(console.log);`,
    },
    {
      key: 'rest-forgot',
      title: '5. Forgot Password',
      description: 'Send a password reset email to the user.',
      code: `fetch("https://auth.subhanh.com/auth/forgot-password", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email: "user@example.com" })
})
  .then(r => r.json())
  .then(console.log);`,
    },
    {
      key: 'rest-admin',
      title: '6. Admin - List All Users',
      description: 'Uses your x-api-key (ADMIN_API_KEY in .env) - admin only.',
      code: `fetch("https://auth.subhanh.com/admin/users?limit=50", {
  headers: { "x-api-key": "YOUR_ADMIN_API_KEY" }
})
  .then(r => r.json())
  .then(data => console.log(data.users));`,
    },
    {
      key: 'rest-python',
      title: '7. Python - Full Auth Flow',
      description: 'Register, login, and fetch profile from Python.',
      code: `import requests

BASE = "https://auth.subhanh.com"

reg = requests.post(f"{BASE}/auth/register", json={
    "email": "user@example.com",
    "password": "secure123",
    "name": "Alice"
})
print(reg.json())

login = requests.post(f"{BASE}/auth/login", json={
    "email": "user@example.com",
    "password": "secure123"
})
token = login.json()["token"]

me = requests.get(f"{BASE}/auth/me", headers={"Authorization": f"Bearer {token}"})
print(me.json())`,
    },
  ];

  return (
    <div className="space-y-8">
      <div>
        <h1>API & SDK Integration</h1>
        <p className="text-sm text-slate-500">
          {oidcEnabled
            ? 'Seamlessly connect external websites and SPAs without client secrets using PKCE'
            : 'Connect external websites, apps, and scripts using the REST and JWT Auth APIs'}
        </p>
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <a
          href="/api/v1/docs"
          target="_blank"
          rel="noreferrer"
          className="p-5 rounded-xl bg-white border border-slate-200 shadow-sm hover:border-indigo-500 transition flex items-center justify-between group"
        >
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 rounded-lg bg-indigo-50 text-indigo-600 flex items-center justify-center font-bold">
              <FileCode className="h-5 w-5" />
            </div>
            <div>
              <h3 className="font-bold text-sm text-slate-900 group-hover:text-indigo-600 transition">
                Interactive Swagger UI
              </h3>
              <p className="text-xs text-slate-400">Browse OpenAPI 3.0 management API endpoints</p>
            </div>
          </div>
          <ExternalLink className="h-4 w-4 text-slate-400 group-hover:text-indigo-600" />
        </a>

        {oidcEnabled && (
          <a
            href="/.well-known/openid-configuration"
            target="_blank"
            rel="noreferrer"
            className="p-5 rounded-xl bg-white border border-slate-200 shadow-sm hover:border-indigo-500 transition flex items-center justify-between group"
          >
            <div className="flex items-center gap-3">
              <div className="h-10 w-10 rounded-lg bg-emerald-50 text-emerald-600 flex items-center justify-center font-bold">
                <ShieldCheck className="h-5 w-5" />
              </div>
              <div>
                <h3 className="font-bold text-sm text-slate-900 group-hover:text-emerald-600 transition">
                  OpenID Connect Discovery
                </h3>
                <p className="text-xs text-slate-400">Standard OIDC metadata and JWKS keystore</p>
              </div>
            </div>
            <ExternalLink className="h-4 w-4 text-slate-400 group-hover:text-emerald-600" />
          </a>
        )}
      </div>

      {/* Code Snippets */}
      {oidcEnabled && (
        <div className="space-y-6">
        <div className="rounded-xl bg-slate-900 text-white p-6 shadow-sm border border-slate-800">
          <div className="flex justify-between items-center mb-3">
            <div className="flex items-center gap-2 text-xs font-semibold text-slate-400">
              <Terminal className="h-4 w-4" /> 1. Install SDK
            </div>
            <button
              onClick={() => copySnippet(sdkInstallCode, 'install')}
              className="text-xs text-slate-400 hover:text-white flex items-center gap-1"
            >
              {copiedKey === 'install' ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
              <span>Copy</span>
            </button>
          </div>
          <pre className="font-mono text-xs bg-slate-950 p-3 rounded-lg overflow-x-auto text-emerald-400">
            {sdkInstallCode}
          </pre>
        </div>

        <div className="rounded-xl bg-slate-900 text-white p-6 shadow-sm border border-slate-800">
          <div className="flex justify-between items-center mb-3">
            <div className="flex items-center gap-2 text-xs font-semibold text-slate-400">
              <FileCode className="h-4 w-4" /> 2. Initiate PKCE Login in Client App
            </div>
            <button
              onClick={() => copySnippet(sdkUsageCode, 'login')}
              className="text-xs text-slate-400 hover:text-white flex items-center gap-1"
            >
              {copiedKey === 'login' ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
              <span>Copy</span>
            </button>
          </div>
          <pre className="font-mono text-xs bg-slate-950 p-3 rounded-lg overflow-x-auto text-slate-300">
            {sdkUsageCode}
          </pre>
        </div>

        <div className="rounded-xl bg-slate-900 text-white p-6 shadow-sm border border-slate-800">
          <div className="flex justify-between items-center mb-3">
            <div className="flex items-center gap-2 text-xs font-semibold text-slate-400">
              <FileCode className="h-4 w-4" /> 3. Handle OAuth Callback & Token Exchange
            </div>
            <button
              onClick={() => copySnippet(callbackCode, 'callback')}
              className="text-xs text-slate-400 hover:text-white flex items-center gap-1"
            >
              {copiedKey === 'callback' ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
              <span>Copy</span>
            </button>
          </div>
          <pre className="font-mono text-xs bg-slate-950 p-3 rounded-lg overflow-x-auto text-slate-300">
            {callbackCode}
          </pre>
        </div>
        </div>
      )}

      {/* Drop-in JWT User Auth Database API */}
      <div className="space-y-4 pt-4 border-t border-slate-200">
        <div>
          <h2 className="text-lg font-bold text-slate-900">User Auth Database - Connect From Any Website</h2>
          <p className="text-sm text-slate-500">
            Full user registration, login, and profile management backed by local JWT auth. Drop this into any website, app, or script.
          </p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50 text-slate-500 uppercase tracking-wider border-b border-slate-200">
              <tr>
                <th className="px-4 py-2.5">Method</th>
                <th className="px-4 py-2.5">Path</th>
                <th className="px-4 py-2.5">Auth</th>
                <th className="px-4 py-2.5">Description</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-slate-700">
              {[
                ['POST', '/auth/register', 'None', 'Create a new user account'],
                ['POST', '/auth/login', 'None', 'Sign in and get JWT token'],
                ['POST', '/auth/forgot-password', 'None', 'Send password reset email'],
                ['POST', '/auth/verify-email', 'Bearer token', 'Resend verification email'],
                ['GET', '/auth/me', 'Bearer token', 'Get my profile'],
                ['PUT', '/auth/me', 'Bearer token', 'Update my profile'],
                ['DELETE', '/auth/me', 'Bearer token', 'Delete my account'],
                ['GET', '/admin/users', 'x-api-key', 'List all users'],
                ['PUT', '/admin/users/:uid', 'x-api-key', 'Update any user'],
                ['DELETE', '/admin/users/:uid', 'x-api-key', 'Delete any user'],
              ].map(([method, path, auth, desc]) => (
                <tr key={`${method}-${path}`}>
                  <td className="px-4 py-2 font-mono font-semibold text-indigo-600">{method}</td>
                  <td className="px-4 py-2 font-mono">{path}</td>
                  <td className="px-4 py-2">{auth}</td>
                  <td className="px-4 py-2">{desc}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="space-y-4">
          {restExamples.map((item) => (
            <div key={item.key} className="rounded-xl bg-slate-900 text-white p-6 shadow-sm border border-slate-800">
              <div className="flex justify-between items-start gap-4 mb-3">
                <div>
                  <div className="flex items-center gap-2 text-xs font-semibold text-slate-200">
                    <Terminal className="h-4 w-4 text-emerald-400" /> {item.title}
                  </div>
                  <p className="text-xs text-slate-400 mt-1">{item.description}</p>
                </div>
                <button
                  onClick={() => copySnippet(item.code, item.key)}
                  className="text-xs text-slate-400 hover:text-white flex items-center gap-1 shrink-0"
                >
                  {copiedKey === item.key ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
                  <span>Copy</span>
                </button>
              </div>
              <pre className="font-mono text-xs bg-slate-950 p-3 rounded-lg overflow-x-auto text-slate-300">
                {item.code}
              </pre>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
