# Authentication

OpenBSP uses API keys stored in the `api_keys` table. Send the key in the
`api-key` header wherever you call: the **REST API** (PostgREST) and the **Edge
Functions** both read it there. What else a request needs differs between them.

## Headers Overview

| Header          | What it carries                      | Who consumes it                                                |
| --------------- | ------------------------------------ | -------------------------------------------------------------- |
| `apikey`        | Supabase anon key or publishable key | Kong gateway → PostgREST (sets Postgres role)                  |
| `Authorization` | `Bearer <token>`                     | PostgREST (validates as JWT) or Edge Function (passes through) |
| `api-key`       | OpenBSP API key                      | RLS via `get_authorized_orgs()`, and the Edge Functions        |

## REST API

PostgREST determines the Postgres role from the `apikey` header. The
`Authorization` header is **optional** — if present, PostgREST validates it as a
JWT and rejects malformed tokens (PGRST301). If absent, it falls back to
`apikey`.

```bash
curl '<SUPABASE_URL>/rest/v1/<table>?select=*' \
  -H "apikey: <SUPABASE_ANON_KEY_OR_PUBLISHABLE_KEY>" \
  -H "api-key: <OPENBSP_API_KEY>"
```

> **⚠️ Do NOT set** `Authorization: Bearer <openbsp_key>` — PostgREST will
> reject it since it's not a valid JWT.

### How RLS resolves the organization

The function `get_authorized_orgs()` in
[`04-01_auth_helpers.sql`](supabase/schemas/04_functions_post_tables/04-01_auth_helpers.sql):

1. Checks `auth.uid()` — if a user JWT is present, resolves org via the `agents`
   table
2. Falls back to `api-key` header — looks up the key in `api_keys` and returns
   the org

For API-key-only requests (no `Authorization` header), `auth.uid()` is null, so
it falls through to step 2.

## Edge Functions

Kong passes the request to the Deno function **without JWT validation**. The
function's own middleware handles auth.

```bash
curl '<SUPABASE_URL>/functions/v1/<function-name>' \
  -X POST \
  -H "api-key: <OPENBSP_API_KEY>" \
  -H "Content-Type: application/json" \
  -d '{}'
```

No `apikey` header needed. Every function that takes an API key
(`whatsapp-management`, `instagram-management`, `tiktok-management`, `billing`
and `mcp`) tells who is calling the same way, with `readCredential()` in
[`supabase_client.ts`](supabase/functions/_shared/supabase_client.ts):

| Credential                    | Path                                                             |
| ----------------------------- | ---------------------------------------------------------------- |
| `api-key: <OPENBSP_API_KEY>`  | API-key path; it wins when `Authorization` is sent too           |
| `Authorization: Bearer <key>` | API-key path too, when the token isn't JWT-shaped (three parts)  |
| `Authorization: Bearer <jwt>` | A person: their Supabase session JWT, checked with Supabase Auth |

On the API-key path the function looks the key up in `api_keys` and works with a
client from `createApiClientFromKey()`, which sends `SUPABASE_ANON_KEY` to
PostgREST and the key in `api-key`, so RLS resolves the org. `slack-management`
and `whatsapp-web-management` take a person's JWT only.

### The `mcp` function

The MCP server takes the credentials above. Humans get the JWT via MCP OAuth: a
401 response carries a `WWW-Authenticate` challenge pointing at
`/mcp/.well-known/oauth-protected-resource`, which names Supabase Auth's native
OAuth 2.1 server (dynamic client registration on) as the authorization server.
Consent UI: `/oauth/consent` in open-bsp-ui, which sends a signed-out person to
sign in first (a first sign-in creates the account) and back to the client at
once when they approved it before.

A person works in the organization they chose last (`set_organization`), else
their oldest: the choice, and where their inbox left off, are kept on their
membership (`agents.extra.mcp`), which they may update under RLS. A person with
no organization yet is let in: the tools say so, and `set_organization` creates
or joins one.

Optional `Allowed-Contacts` / `Allowed-Accounts` headers (comma-separated phone
numbers) restrict which contacts/accounts an API key's caller can touch; empty
or absent means unrestricted (RLS still applies). A restricted key gets no
`query` or `change` tool.

`query` and `change` forward to PostgREST and the Edge Functions with the
caller's own credentials (the person's JWT, or the key in `api-key`); the
credentials in the tool's arguments are dropped.

## Supabase JS Client

```typescript
createClient<Database>(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_ANON_KEY")!, // sent as apikey + Authorization automatically
  {
    auth: { persistSession: false },
    global: {
      headers: { "api-key": token }, // OpenBSP key as custom header
    },
  },
);
```

The JS client sends the second argument as both `apikey` and
`Authorization: Bearer` automatically.

## Request Flow

```
REST API                              Edge Function
────────                              ─────────────
  apikey ──► Kong ──► PostgREST         api-key ──► Kong ──► Deno function
                        │                                      │
                    (validates JWT      (no JWT validation,    │
                     if Authorization    passes through)       │
                     is present)                               ▼
                        │                               middleware reads
                        ▼                               api-key (or a non-JWT
                    sets Postgres role                  bearer), looks it up
                        │                               in api_keys
                        ▼
                    RLS policies call
                    get_authorized_orgs()
                        │
                    reads api-key header
                    from request.headers
                        │
                    looks up in api_keys
```

## Test Results

Tested against local Supabase with anon key in `apikey` and OpenBSP key
`1234567890` in `api-key`:

| `Authorization` header | HTTP   | Notes                                        |
| ---------------------- | ------ | -------------------------------------------- |
| `Bearer <anon_jwt>`    | ✅ 200 | Standard flow                                |
| _(omitted)_            | ✅ 200 | PostgREST uses `apikey` for role             |
| `Bearer fake_garbage`  | ❌ 401 | PGRST301 — PostgREST rejects before SQL runs |
| `Bearer <openbsp_key>` | ❌ 401 | PGRST301 — not a JWT                         |

Publishable key (`sb_publishable_...`) also works as `apikey`.
