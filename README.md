<p>
<a href="https://openbsp.dev"><picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="readme/banner-still.webp">
  <img src="readme/banner.webp" alt="Bernardo, a hermit crab with a server for a shell, waves from a beach at sunset" width="100%">
</picture></a>
</p>

<h1 align="center">OpenBSP API</h1>
<p align="center">
  <strong>A single API, MCP, CLI or UI for WhatsApp, Instagram and TikTok</strong>
</p>

<p align="center">
  <a href="https://openbsp.dev"><img src="https://img.shields.io/badge/website-openbsp.dev-f8d338.svg?labelColor=2a1230" alt="Website: openbsp.dev"></a>&nbsp;
  <a href="https://unlicense.org/"><img src="https://img.shields.io/badge/license-Unlicense-c26a3d.svg?labelColor=2a1230" alt="License: Unlicense"></a>&nbsp;
  <a href="https://github.com/matiasbattocchia/open-bsp-api/stargazers"><img src="https://img.shields.io/github/stars/matiasbattocchia/open-bsp-api?style=flat&color=f8d338&labelColor=2a1230" alt="GitHub Stars"></a>&nbsp;
  <a href="https://github.com/matiasbattocchia/open-bsp-api/commits/main"><img src="https://img.shields.io/github/last-commit/matiasbattocchia/open-bsp-api?color=c26a3d&labelColor=2a1230" alt="Last Commit"></a>&nbsp;
  <a href="https://chat.whatsapp.com/Ch6AwZizSDt5quzHodcYh5"><img src="https://img.shields.io/badge/Community-25D366?logo=whatsapp&logoColor=white" alt="Community"></a>&nbsp;
  <a href="https://www.instagram.com/openbsp"><img src="https://img.shields.io/badge/@openbsp-E4405F?logo=instagram&logoColor=white" alt="Instagram"></a>&nbsp;
  <a href="https://www.tiktok.com/@openbsp"><img src="https://img.shields.io/badge/@openbsp-000000?logo=tiktok&logoColor=white" alt="TikTok"></a>
</p>

<p align="center">
  Give your agents tools for a self-improvement loop: publish, promote, message, measure. Then repeat.
</p>
<p align="center">
  Open-source Business Service Provider. Built with Deno 🦕 and Postgres 🐘, powered by Supabase ⚡.
</p>

|                                                     |       WhatsApp        |  Instagram  |   TikTok    |
| --------------------------------------------------- | :-------------------: | :---------: | :---------: |
| **Posting**<br>Publish posts, reels and stories     |           —           |     ✅      |     ✅      |
| **Comments**<br>Reply to every comment              |           —           |     ✅      |     ✅      |
| **Messaging**<br>Send and receive DMs               |          ✅           |     ✅      |     ✅      |
| **Analytics**<br>Post and account metrics           |           —           |     ✅      |     ✅      |
| **Scheduler**<br>Queue posts and messages for later |          ✅           |     ✅      |     ✅      |
| **Comments to DM**<br>Auto-DM every commenter       |           —           |     ✅      |      —      |
| **Ads**<br>Run paid campaigns                       | ✅ Marketing messages | Coming soon | Coming soon |

> [!IMPORTANT]
> On the hosted version, Instagram posting and metrics wait for Meta's approval,
> and TikTok messages for TikTok's. Expected for mid-January 2027.

> [!NOTE]
> OpenBSP is designed for both individual businesses and service providers. You
> can use it to manage your own, or leverage its features to become a
> [Meta Business Partner](https://developers.facebook.com/docs/whatsapp/solution-providers)
> and offer services to other organizations.

<p align="center">
  <a href="https://web.openbsp.dev"><img src="button-start.svg" alt="Start at web.openbsp.dev" height="44"></a>&nbsp;&nbsp;
  <a href="#self-host-deployment"><img src="button-self-host.svg" alt="Self-host it" height="44"></a>
</p>

## Table of contents

**Quickstart**

- [API](#api)
- [MCP](#mcp)
- [CLI](#cli)
- [Claude plugin](#claude-plugin)
- [UI](#ui)
- [n8n](#n8n)

**Platforms**

- [Description](#description)
- [Hosted version](#hosted-version)
- [Self-host deployment](#self-host-deployment)

**Channels**

- [WhatsApp integration](#whatsapp-integration)
- [Instagram integration](#instagram-integration)
- [App review](#app-review)
- [TikTok integration](#tiktok-integration)
- [WhatsApp Web integration (unofficial API)](#whatsapp-web-integration-unofficial-api)
- [Telegram integration](#telegram-integration)
- [Slack integration](#slack-integration)

**Development**

- [Architecture](#architecture)
- [Local development](#local-development)

**Community**

- [Related open-source projects](#related-open-source-projects)
- [Acknowledgments](#acknowledgments)
- [Community](#community)

## Quickstart

<p>
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="readme/quickstart-still.webp">
  <img src="readme/quickstart.webp" alt="Bernardo, a hermit crab with a server for a shell, rides a cable lift down into the sea" width="100%">
</picture>
</p>

Sign up at [web.openbsp.dev](https://web.openbsp.dev), or
[self-host it](#self-host-deployment), and connect an account in Integrations.
Then work with it from any of these: they all share the same accounts and
messages.

### API

Receive and send WhatsApp messages in two steps. Create an API key first, in
Settings → API Keys. Every call below sends two headers: `apikey` (the public
Supabase key) and `api-key` (your secret key).

The API is [PostgREST](https://postgrest.org) over the database, every table is
an endpoint, so you can use plain REST or any
[Supabase SDK](https://supabase.com/docs/reference) (JS, Python, Dart, …). The
address before this one, `https://nheelwshzbgenpavwhcy.supabase.co`, keeps
working.

**1. Receive messages** — register a webhook; OpenBSP POSTs every new message to
your URL:

```bash
curl -X POST 'https://api.openbsp.dev/rest/v1/webhooks' \
  -H 'apikey: <PUBLISHABLE_KEY>' -H 'api-key: <API_KEY>' \
  -H 'Content-Type: application/json' \
  -d '{
    "organization_id": "<ORG_ID>",
    "tables": ["messages"],
    "operations": ["insert"],
    "url": "https://your-app.com/webhook"
  }'
```

Your endpoint receives the **`messages` table row as is**, wrapped in a thin
envelope:

```jsonc
{
  "id": "6f1c…", // the delivery's: a retry repeats it
  "entity": "messages",
  "action": "insert",
  "data": {
    // the row, exactly as stored
    "id": "9b2d…",
    "organization_id": "…",
    "conversation_id": "…",
    "external_id": "wamid.…",
    "service": "whatsapp",
    "organization_address": "<PHONE_NUMBER_ID>",
    "conversation_address": "5491155551234",
    "sender_address": "5491155551234",
    "content": {
      "version": "1",
      "type": "text",
      "kind": "text",
      "text": "Hi!"
    },
    "status": { "delivered": "2026-07-17T12:00:00Z" },
    "timestamp": "2026-07-17T12:00:00Z"
  }
}
```

Reply when `data.sender_address` is set — the contact authored it; it is null on
your own outgoing rows, which the webhook also fires for (and, with `"update"`,
for status changes). A delivery your endpoint fails (not a 2xx, or no answer in
10 s) is tried again for 12 hours, so the same `id` can come twice. Every
delivery is signed ([Standard Webhooks](https://www.standardwebhooks.com)) with
the webhook's `signing_secret`, read from its `decrypted_vault`
(`select=*,decrypted_vault`): check it with a Standard Webhooks library,
`new Webhook(signing_secret).verify(rawBody, headers)`.

**2. Send a message** — insert a row; OpenBSP dispatches it to WhatsApp:

```bash
curl -X POST 'https://api.openbsp.dev/rest/v1/messages' \
  -H 'apikey: <PUBLISHABLE_KEY>' -H 'api-key: <API_KEY>' \
  -H 'Content-Type: application/json' \
  -d '{
    "organization_id": "<ORG_ID>",
    "organization_address": "<PHONE_NUMBER_ID>",
    "conversation_address": "5491155551234",
    "service": "whatsapp",
    "content": {
      "version": "1",
      "type": "text",
      "kind": "text",
      "text": "Hello from OpenBSP!"
    }
  }'
```

The same insert through the Supabase JS SDK:

```js
import { createClient } from "@supabase/supabase-js";

const supabase = createClient(
  "https://api.openbsp.dev",
  "<PUBLISHABLE_KEY>",
  { global: { headers: { "api-key": "<API_KEY>" } } },
);

await supabase.from("messages").insert({
  organization_id: "<ORG_ID>",
  organization_address: "<PHONE_NUMBER_ID>",
  conversation_address: "5491155551234",
  service: "whatsapp",
  content: {
    version: "1",
    type: "text",
    kind: "text",
    text: "Hello from OpenBSP!",
  },
});
```

#### Guides

- **[Example](examples/README.md)**: a runnable, read-only Supabase JS client
  with error handling.
- **[Integrating](INTEGRATING.md)**: offer WhatsApp or Instagram in your
  product. Your customers connect their accounts from a link, and you get their
  messages and credentials.
- **[Migrating from Twilio](MIGRATING_FROM_TWILIO.md)**: mostly a direct port,
  as both run on Meta's Cloud API; only templates need to be registered again.
  It also covers media, templates, locations and the full message schema.
- **[Migrating from whatsapp-web.js](MIGRATING_FROM_WHATSAPP_WEB_JS.md)**: from
  a personal account on an unofficial library to a WhatsApp Business account.
  Some features, such as managing groups, don't exist there: read its
  compatibility matrix first.

### MCP

Claude, ChatGPT, Cursor or any other [MCP](https://modelcontextprotocol.io)
client reads and answers your WhatsApp, Instagram and Slack messages, publishes
your posts, and reaches the whole OpenBSP API. The server's URL, over Streamable
HTTP:

```
https://api.openbsp.dev/mcp
```

In Claude Desktop or ChatGPT, add it as a custom connector. In Claude Code, run
this and then authenticate from the `/mcp` panel:

```bash
claude mcp add --transport http openbsp https://api.openbsp.dev/mcp
```

There are two ways to sign in:

- **OAuth (people, recommended)** — the client opens the browser, and you sign
  in with Google or GitHub. A first sign-in creates your account; then ask
  Claude to create your organization (or join one you were invited to) and
  connect an account. It has the same access you have in the app.
- **API key (servers and bots)** — send an `api-key: <API_KEY>` header
  (`Authorization: Bearer <API_KEY>` also works). A key reaches its whole
  organization, within its role.

A client configured with an API key (`claude_desktop_config.json` as an
example):

```json
{
  "mcpServers": {
    "openbsp": {
      "url": "https://api.openbsp.dev/mcp",
      "headers": {
        "api-key": "<API_KEY>"
      }
    }
  }
}
```

| Tool               | Description                                                                              |
| ------------------ | ---------------------------------------------------------------------------------------- |
| `status`           | What is set up: the organization, its accounts on every service and their state          |
| `organizations`    | Your organizations and the invitations waiting for you (OAuth only)                      |
| `set_organization` | Work in one of them, create one, or join one you were invited to (OAuth only)            |
| `connect`          | A link that connects WhatsApp Business, Instagram or TikTok; a WhatsApp Web pairing code |
| `inbox`            | What arrived since the last check, every service; opens one conversation                 |
| `reply`            | Sends a text in a conversation, on its service                                           |
| `publish`          | Publishes a post on Instagram or TikTok, now or at a time                                |
| `metrics`          | How the Instagram and TikTok accounts and their posts do: totals, days, audience, posts  |
| `query`            | Reads anything in the API (PostgREST, Edge Functions)                                    |
| `change`           | Creates, updates or deletes through the API                                              |
| `api_reference`    | Tables, PostgREST syntax and endpoints, for `query` and `change`                         |

- **Permissions**: each tool says whether it only reads (MCP annotations), so a
  client can let reads through and ask before each reply or change.
- **The inbox** shows one-to-one conversations in full, and each group or
  channel as one line that Claude opens when you want it. With OAuth it picks up
  where your last check left off. An API key keeps no place: pass `since`, which
  each result gives. Times are in UTC.
- **What needs you** comes first, in `status` and, with OAuth, in the inbox: an
  invitation waiting, an account its service broke, a plan's limit near or
  reached.

### CLI

Read and answer messages, publish posts, send campaigns and call the API from
any terminal, script or agent with a shell:

```bash
npx @openbsp/cli login
openbsp inbox
openbsp reply <conversation> "Yes, we have one left."
openbsp api "/rest/v1/conversations?select=id,name&limit=5"
```

It signs in in the browser, or takes an organization's API key in
`OPENBSP_API_KEY`. See [`cli/README.md`](cli/README.md).

### Claude plugin

With the OpenBSP plugin, Claude Code reads and answers your WhatsApp, Instagram
and Slack messages — asking you before each answer goes out, or answering on its
own — and reaches the whole API through its `query` tool. It adds to the
[MCP server](#mcp) what a local one can: setup questions in Claude Code's own
menus and a permission mode.

```bash
claude plugin install openbsp --marketplace matiasbattocchia/open-bsp-api
```

The install asks whether Claude may send and change things (read only, ask
first, allow; later in `/config`). Then Claude offers to set OpenBSP up, and
asks you, one question at a time in the terminal, about Google or GitHub sign-in
(a first one creates your account), creating or joining an organization,
connecting accounts and how often it checks. No visit to the web app is needed.
See [`plugin/README.md`](plugin/README.md) for full documentation.

### UI

**🖥️ [OpenBSP UI](https://github.com/matiasbattocchia/open-bsp-ui)** — The web
app at [web.openbsp.dev](https://web.openbsp.dev), built with React and
Tailwind, to manage conversations, contacts, AI agents and connected accounts.

https://github.com/user-attachments/assets/1ef30dde-9de1-4f5a-856a-db34ca2e3063

### n8n

Trigger on incoming messages and delivery-status changes. Every event can carry
the **full conversation context**, so your AI node replies with history.

Send text, media, templates, locations, and contacts; read conversations,
contacts, and templates.

**🔌
[OpenBSP n8n nodes](https://github.com/matiasbattocchia/n8n-nodes-openbsp)** —
The official n8n community node package for OpenBSP.

## Description

<p>
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="readme/description-still.webp">
  <img src="readme/description.webp" alt="In an undersea hall, messages from WhatsApp, Instagram and TikTok land as rows of one table" width="100%">
</picture>
</p>

OpenBSP is a multi-tenant platform that connects accounts on WhatsApp,
Instagram, TikTok, Telegram and Slack. Everything that comes in and goes out is
a row in a Postgres database, powered by Supabase: insert one to send a message
or publish a post, and read them all back when you need them.

### Core features

- 💬 **One API for every channel**: messages, media, replies and reactions have
  the same shape on all of them.
- 📣 **Posts and comments**: publish or schedule posts on Instagram and TikTok,
  and answer their comments; on Instagram, also with a DM.
- 📨 **WhatsApp campaigns**: send a template to a list, as fast as the account's
  limits allow. A campaign pauses itself when Meta refuses its messages, its
  quality drops or too many people opt out.
- 📊 **Metrics**: how your Instagram and TikTok accounts and posts do, day by
  day.
- 🤖 **AI agents**: [built in, or your own](#ai-agents), with
  [media](#media-processing) turned into text for them.
- 🔌 **Webhooks**: new messages, delivery statuses and account changes reach
  your server signed, and are retried for 12 hours.
- 🔗 **WhatsApp Coexistence**: connect a number that is already on the WhatsApp
  Business app, and
  [keep using the app](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users).
- 🏢 **Multi-tenant**: each organization has its own accounts, members, roles
  and API keys, isolated from the rest by row-level security.
- 🤝 **Ready for service providers**: your customers connect their accounts from
  [a link you send them](INTEGRATING.md), under OpenBSP's Meta app or, when you
  self-host, your own.

### AI agents

<p>
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="readme/agents-still.webp">
  <img src="readme/agents.webp" alt="An octopus with a headset answers eight chats at once" width="100%">
</picture>
</p>

Create lightweight agents or connect to external, more advanced agents using
different protocols like `chat-completions` and
[`responses`](https://openresponses.org). Lightweight agents can use built-in
tools:

- MCP client
- SQL client
- HTTP client
- Calculator

Once your organization has answered a contact, the agent stays quiet until they
write again. An answer is anything that goes out from the organization, from the
API or a companion device: a message, a file, a reaction, a campaign, an
automatic greeting. Only what `agent-client` itself writes is the agent's:
everything that comes in through the API counts as a person's, what the agent's
own tools send there included.

> [!IMPORTANT]
> This project prioritizes a decoupled architecture between communication and
> agent logic. Advanced agents built with frameworks like the OpenAI SDK or
> Google ADK should be deployed as external services.

### Media processing

Interpret and extract information from media and document files, including:

- Audio
- Images
- Video
- PDF
- Other text-based documents (CSV, HTML, TXT, etc.)

## Hosted version

<p>
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="readme/hosted-still.webp">
  <img src="readme/hosted.webp" alt="A harbour town at night, on the back of a giant turtle" width="100%">
</picture>
</p>

A managed instance is available at
**[web.openbsp.dev](https://web.openbsp.dev)** — same codebase as this repo,
running on Supabase. Sign up with a Google or GitHub account.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="meta-business-partner-dark.png">
  <img src="meta-business-partner-light.png" alt="Meta Business Partner" width="200">
</picture>

The hosted instance is operated by Matías Battocchia, a registered **Meta Tech
Partner**.

### Plans

|                          | Free             | Pro                                          |
| ------------------------ | ---------------- | -------------------------------------------- |
| Price                    | $0               | $9 / month                                   |
| Messages                 | 5k / month       | 100k / month, then $1 / 10k, up to 1M        |
| Storage                  | 1 GB             | 10 GB, then $0.10 / GB a month, up to 100 GB |
| Conversations (Contacts) | Unlimited        | Unlimited                                    |
| Connections (Accounts)   | 3                | Unlimited                                    |
| Agents (Seats)           | Unlimited        | Unlimited                                    |
| AI Credits               | $1.00 (one-time) | $1.00 (one-time)                             |

Prices are before tax. For higher limits or a special feature,
[get in touch](#community).

**What counts**

- **Messages**: sent and received, on any channel, the ones sent from the phone
  included. At the limit, sending stops until the next month; received messages
  keep arriving.
- **Storage**: the files in your messages and the ones you upload. At the limit,
  no more files are stored: new media arrives without its file. Extra storage is
  charged on the month's daily average.
- **AI credits**: what AI agents and media processing spend on OpenBSP's AI
  keys. With your own provider's API key, they spend none.

**Changing plans and paying**

- Owners change plans in Settings → Plans. An upgrade is paid upfront and starts
  a new month that day, its counts from zero. A move to Free waits for the end
  of the month already paid.
- Each month has one invoice: the plan for the month that starts, and the extra
  messages and storage of the one that ended.
- Payments go through [Dodo Payments](https://dodopayments.com), the seller of
  record, which adds the tax and emails the receipt. The payment method is
  saved, and the next invoices are charged to it.
- An unpaid invoice can be paid for 14 days in Settings → Billing, and its
  owners are reminded by email. After that the organization moves to Free, and
  owes only the days and the extras it used.
- An organization on Free with no connected account and nobody signing in for 90
  days is deleted.

### Data portability

Your data is yours. You can export your organization's data from the hosted
instance and load it into a self-hosted deployment — both run the same schema,
and all data is scoped by organization with no cross-org dependencies.

### Data deletion

Deleting an organization is immediate and irreversible: all of its database rows
(contacts, conversations, messages, agents, addresses, billing) are removed in a
single cascading delete. Media files in Storage have no foreign key to the
organization, so they are not deleted in that transaction — instead an hourly
background sweep (`storage-gc`) removes the files of any organization that no
longer exists. Expect attachments to linger for up to an hour after deletion;
they are inaccessible in the meantime (Storage RLS denies reads for orgs you
don't belong to).

## Self-host deployment

<p>
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="readme/self-host-still.webp">
  <img src="readme/self-host.webp" alt="Bernardo in front of a house of their own, a server with a bird singing on its garden roof" width="100%">
</picture>
</p>

> [!NOTE]
> **Deploy your own instance in under 15 minutes** — no local environment
> required.

1. [Fork](https://github.com/matiasbattocchia/open-bsp-api/fork) this repo (1
   min)
2. Create a [Supabase](https://supabase.com) project (5 min)
3. Connect the project to your fork via the
   [Supabase GitHub Integration](https://supabase.com/docs/guides/deployment/branching/github-integration)
   (5 min)

You are live! 🚀 Pushes to your default branch will automatically deploy
database migrations and Edge Functions.

<details>
<summary>
Option A: deploy via Supabase GitHub Integration
</summary>

##### Connection

0. Navigate to your
   [Supabase project's Dashboard](https://supabase.com/dashboard)
1. Go to **Project Settings** > **Integrations**
2. Under **GitHub Integration**, click **Authorize GitHub**
3. On the GitHub authorization page, click **Authorize Supabase**
4. Back on the Integrations page, choose your forked **open-bsp-api** repository
5. Set the **Working directory** to `.`
6. Enable **Deploy to production**
7. Set the **Production branch** to `main`
8. Click **Enable integration**

##### Vault secrets

> Create the secrets at Supabase Dashboard > Integrations > Vault > Secrets >
> Add new secret

- **edge_functions_url**:
  `https://{SUPABASE_PROJECT_ID}.supabase.co/functions/v1`
- **edge_functions_token**: the `SUPABASE_SERVICE_ROLE_KEY`

##### Release

> From GitHub > ➕ (the button near the `<> Code` button) > Create new file >
> Name it something like `.trigger_deploy` > Commit changes... > Commit directly
> to the `main` branch > Commit changes

A one-time push to your fork is required to trigger the very first deploy. After
that it is no longer needed — every time you sync your fork with this
repository, the deploy happens automatically.

Please upvote [this request](https://github.com/orgs/supabase/discussions/45554)
to help Supabase improve this process.

</details>

<details>
<summary>
Option B: deploy via GitHub Actions
</summary>

The repository also ships with a `Release` GitHub Actions workflow that performs
the same deployment from inside CI. The workflow is set to `workflow_dispatch:`
only — it does **not** run on push. This path is **optional** and useful if you
mirror this repo to another host (e.g. GitLab) or prefer keeping deployments
self-contained in GitHub Actions instead of relying on Supabase's integration.

##### Secrets

> Create the secrets at GitHub > Repository > Settings ⚙️ > Secrets and
> variables \*️⃣ > Actions > Secrets
>
> <!-- `https://github.com/{github_account}/open-bsp-api/settings/secrets/actions` -->

- **SUPABASE_ACCESS_TOKEN**: A
  [personal access token](https://supabase.com/dashboard/account/tokens)
- **SUPABASE_DB_PASSWORD**
  <!-- Get it at Supabase > Project > Database > Settings > Database password `https://supabase.com/dashboard/project/{project_id}/database/settings` -->
- **SUPABASE_SERVICE_ROLE_KEY**: you can use a secret key instead of the legacy
  service role key
  <!-- Get it at Supabase > Project > Project Settings > API keys > API Keys > Secret keys `https://supabase.com/dashboard/project/{project_id}/settings/api-keys/new` -->

##### Variables

> Create the variables at GitHub > Repository > Settings ⚙️ > Secrets and
> variables \*️⃣ > Actions > Variables
>
> <!-- `https://github.com/{github_account}/open-bsp-api/settings/variables/actions` -->

- **SUPABASE_PROJECT_ID**
  <!-- the `{project_id}` in `https://supabase.com/dashboard/project/{project_id}` -->
- **SUPABASE_SESSION_POOLER_HOST**: it is like
  `aws-0-us-east-1.pooler.supabase.com`
  <!-- Found at Supabase > Project > Connect 🔌 > Session pooler > View parameters > Host `https://supabase.com/dashboard/project/{project_id}/database/schemas?showConnect=true` -->

##### Release

> Go to GitHub > Repository > Actions ▶️ > Release
>
> <!-- `https://github.com/{github_account}/open-bsp-api/actions/workflows/release.yml` -->

1. Click **Run workflow**

</details>

**Inactive organizations.** A daily job deletes the organizations that have had
no connected account, no member signing in and no paid plan for 90 days, with
their data. To keep them, unschedule it:

```sql
select cron.unschedule('delete-inactive-organizations');
```

**Resend (optional).** Emails go out through [Resend](https://resend.com) once
the edge functions have these secrets: invitations to an organization, plan
limits, problems with a connected account, paused campaigns and invoices.
Without them, nothing is emailed and the app works the same.

- **RESEND_API_KEY**: an API key with sending access
- **EMAIL_FROM**: the sender, on a domain verified at Resend, such as
  `Your company <notifications@example.com>`
- **APP_URL**: where the emails' links point, your copy of the web app (default
  `https://web.openbsp.dev`)

**Payments (optional).** Plans are paid through
[Dodo Payments](https://dodopayments.com) once the edge functions have these
secrets. Without them, the app says that there are no online payments, and an
operator changes plans with the service role
(`POST /functions/v1/billing/plan`).

- **DODO_API_KEY**: an API key with write access; one of test mode
  (`dodo_test_...`) makes test payments
- **DODO_PRODUCT_ID**: a subscription product (`pdt_...`) in the same mode, with
  its price before tax. One stands for every plan, and its name is what payers
  read: what is charged, and for what, is sent with each payment
- **DODO_WEBHOOK_SECRET**: the signing secret of a webhook with the URL
  `https://{project_id}.supabase.co/functions/v1/dodo-webhook` and the events
  `payment.succeeded`, `payment.failed`, `refund.succeeded`, `dispute.accepted`,
  `dispute.lost` and `subscription.cancelled`

Outside test mode, Dodo Payments opens checkouts only for a website it approved.
It charges nothing under $1.

To give an organization more time to pay, move the last day of its unpaid
invoices before it passes. Its owners are reminded again before the new one:

```sql
update billing.invoices
set due_on = '2027-01-31'
where organization_id = '<organization id>'
  and status = 'issued';
```

## WhatsApp integration

<p>
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="readme/whatsapp-still.webp">
  <img src="readme/whatsapp.webp" alt="Bottles with messages reach the WhatsApp hut on the beach" width="100%">
</picture>
</p>

To connect your OpenBSP project to the WhatsApp API, you'll need to setup a Meta
App with the WhatsApp product and configure the following Edge Functions
secrets. You can set these up in two ways:

- **Direct configuration**: Add them directly in your Supabase dashboard at
  Supabase > Project > Edge Functions > Secrets.
  <!-- `https://supabase.com/dashboard/project/{project_id}/functions/secrets` -->
- **GitHub Actions**: Set them as GitHub Actions secrets in your repository
  settings and re-run the _Release_ action to automatically deploy them.

#### Secrets

- **META_SYSTEM_USER_ID**
- **META_SYSTEM_USER_ACCESS_TOKEN**
- **META_APP_ID**
- **META_APP_SECRET**
- **WHATSAPP_VERIFY_TOKEN**

Follow these steps to obtain the required credentials.

<details>
<summary>
Step 0: Overview
</summary>

There is quiet a Meta nomenclature of entities that you might want to get in
order to not to get lost in the platform.

- **Business profile** - This is the top-level entity, represents a business.
  Has users and assets.
- **User** - Real or system users. System users can have access tokens. Users
  belong to a business portfolio and can have assigned assets.
- **Asset** - WhatsApp accounts, Instagram accounts, Meta apps, among others.
  Assets belong to a business portfolio and are assigned to users.
- **App** - An asset that integrates Meta products such as the WhatsApp Cloud
  API.
- **WhatsApp Business Account (WABA)** - A WhatsApp account asset, can have many
  phone numbers.
- **Phone number** - A registered phone number within the WhatsApp Cloud API.
  Belongs to a WABA.

> For more details, refer to
> [Cloud API overview](https://developers.facebook.com/docs/whatsapp/cloud-api/overview).

</details>

<details>
<summary>
Step 1: Create a Meta app (skip if you already have one)
</summary>

1. Navigate to [My Apps](https://developers.facebook.com/apps)
2. Click **Create App**
3. Select the following options:
   - **Use case**: Other
   - **App type**: Business
4. Add the **WhatsApp** product to your app
5. Click **Add API**
6. Disregard the screen that appears next and proceed to the next step

</details>

<details>
<summary>
Step 2: Create a system user
</summary>

1. Get into the [Meta Business Suite](https://business.facebook.com). If you
   have multiple portfolios, select the one associated with your app
2. Go to Settings > Users > System users
   <!-- `https://business.facebook.com/latest/settings/system_users` -->
3. Add an **admin system user**
4. Copy the **ID** → **META_SYSTEM_USER_ID**
5. Assign your app to the user with **full control** permissions
6. Generate a token with these permissions:
   - `business_management`
   - `whatsapp_business_messaging`
   - `whatsapp_business_management`
7. Copy the **Access Token** → **META_SYSTEM_USER_ACCESS_TOKEN**

> For detailed instructions on system user setup, refer to the
> [WhatsApp Business Management API documentation](https://developers.facebook.com/docs/whatsapp/business-management-api/get-started).

</details>

<details>
<summary>
Step 3: Get the app credentials
</summary>

1. Navigate to [My Apps](`https://developers.facebook.com/apps`) > App Dashboard
   <!-- `https://developers.facebook.com/apps/{app_id}` -->
2. Go to App settings > Basic
   <!-- `https://developers.facebook.com/apps/{app_id}/settings/basic` -->
3. Copy the following values:
   - **App ID** → **META_APP_ID**
   - **App secret** → **META_APP_SECRET**

> Multiple Meta apps are supported by separating values with `|` (pipe)
> characters. For example: `META_APP_ID=app_id_1|app_id_2` and
> `META_APP_SECRET=app_secret_1|app_secret_2`.

</details>

<details>
<summary>
Step 4: Configure the WhatsApp Business Account webhook
</summary>

### Part A

1. Within the App Dashboard
2. Go to WhatsApp > Configuration
   <!-- `https://developers.facebook.com/apps/{app_id}/whatsapp-business/wa-settings` -->
3. Set the **Callback URL** to:
   `https://{SUPABASE_PROJECT_ID}.supabase.co/functions/v1/whatsapp-webhook`
4. Choose a secure token for **WHATSAPP_VERIFY_TOKEN** → Set it as the **Verify
   token**, but **do not** click **Verify and save** yet!
5. Ensure your Edge Functions environment variables are up-to-date
   - If you configured secrets directly in your Supabase dashboard, no further
     action is needed at this point
   - If you set secrets via GitHub Actions, re-run the _Release_ action now to
     deploy them to your Edge Functions
6. Click **Verify and save**
7. Disregard the screen that appears next and proceed to the next step

> Multiple Meta apps are supported by appending the query param
> `?app_id={META_APP_ID}` to the callback URL. For example:
> `https://{SUPABASE_PROJECT_ID}.supabase.co/functions/v1/whatsapp-webhook?app_id=app_id_2`.

### Part B

1. Within the App Dashboard
2. Go to WhatsApp > Configuration
   <!-- `https://developers.facebook.com/apps/{app_id}/whatsapp-business/wa-settings` -->
3. Subscribe to the following **Webhook fields**:
   - `account_update`
   - `messages`
   - `history`
   - `smb_app_state_sync`
   - `smb_message_echoes`
   - `user_id_update`
   - `message_template_status_update`
   - `message_template_components_update`
   - `template_category_update`
   - `message_template_quality_update`
   - `user_preferences`
   - `phone_number_quality_update`
   - `business_capability_update`
   - `phone_number_name_update`
   - `security`
   - `account_alerts`
   - `account_review_update`

   The three template fields keep the organizations' copies of their templates
   current, which template messages are checked against and rendered from. The
   quality field puts each template's quality score on its copy.
   `user_preferences` records a contact's stop or resume of the account's
   marketing messages on its address (`extra.marketing_messages`), and a
   marketing template to one who stopped is refused. The rest keep on the
   account what Meta last said of it: the number's throughput and its
   portfolio's messaging limit (also read daily, with its quality rating:
   `extra.throughput`, `extra.messaging_limit`, `extra.quality_rating`), its
   display name's review (an approved name becomes its verified name), its PIN
   and two-step verification, its alerts and its account's review. What changes,
   a template's status and quality included, is also written to the
   organization's logs, under the field's name.

> Optionally, test the configuration so far. In the `messages` subscription
> section, click **Test**. You should see the request in Supabase > Project >
> Edge Functions > Functions > whatsapp-webhook > Logs.
>
> <!-- `https://supabase.com/dashboard/project/{project_id}/functions/whatsapp-webhook/logs` -->
>
> You might observe an error in the logs. This is an expected outcome at this
> stage; the simple fact that a log entry appears confirms that the webhook is
> successfully receiving events.

</details>

<details>
<summary>
Step 5: Add a phone number
</summary>

If you decide to add the **test number**,

1. Within the App Dashboard
2. Go to WhatsApp > API Setup
   <!-- `https://developers.facebook.com/apps/{app_id}/whatsapp-business/wa-dev-console` -->
3. Click **Generate access token** (you can't use the one you got from step 2
   here)
4. Copy these values:
   - **Phone number ID**
   - **WhatsApp Business Account ID**
5. Select a recipient phone number
6. Send messages with the API > **Send message**

> The test number doesn't seem to fully activate to receive messages unless you
> send a test message at least once.

In order to add a **production number**,

1. Click **Add phone number**
2. Follow the flow
3. Navigate to
   [WhatsApp Manager](https://business.facebook.com/latest/whatsapp_manager/overview)
4. Go to Account tools > Phone numbers
   <!-- `https://business.facebook.com/latest/whatsapp_manager/phone_numbers` -->
5. Copy these values:
   - **Phone number ID**
   - **WhatsApp Business Account ID**

### For any number you add

Create an organization if you haven't done that already.

```sql
insert into public.organizations (name, extra) values
  ('Default', '{}')
;
```

Note the **organization ID**.

Register the phone number with your organization in the system.

```sql
insert into public.organizations_addresses (
    organization_id,
    service,
    address,
    status,
    extra,
    vault
  ) values (
    '<Organization ID>',                     -- ID from the previous step
    'whatsapp',
    '<Phone number ID>',                     -- Meta's phone_number_id (NOT the phone number)
    'connected',                             -- 'connected' | 'disconnected'
    jsonb_build_object(
      'waba_id',       '<WhatsApp Business Account ID>', -- WhatsApp Business Account ID
      'phone_number',  '<Phone number>',      -- bare E.164 digits, no '+', no spaces
      'verified_name', 'Acme Inc.',           -- Optional: display name shown to recipients
      'business_id',   '<Meta Business Portfolio ID>', -- Optional: Meta Business Portfolio ID (parent of the WABA)
      'flow_type',     'new_phone_number'     -- 'new_phone_number' | 'existing_phone_number'
    ),
    -- Optional: a per-WABA token, kept encrypted in Supabase Vault; null uses
    -- the system user token
    jsonb_build_object('access_token', '<System User Token>')
  );
```

</details>

## Instagram integration

<p>
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="readme/instagram-still.webp">
  <img src="readme/instagram.webp" alt="Parrots carry letters to the Instagram lighthouse" width="100%">
</picture>
</p>

OpenBSP connects Instagram professional accounts: DMs arrive in the inbox;
comments on the account's posts arrive in each post's publication and in the
commenter's chat, where they are answered in public or, once, with a DM; and the
account publishes posts, reels and stories, now or scheduled.

To connect your OpenBSP project to the Instagram API, you'll need to setup a
Meta App with the Instagram product and configure the following Edge Functions
secrets.

Please go through the WhatsApp integration step 1 if you haven't got a Meta App
yet.

> [!IMPORTANT]
> OpenBSP integrates with Instagram using **Instagram login** (not Facebook
> login).

#### Secrets

- **INSTAGRAM_APP_ID**
- **INSTAGRAM_APP_SECRET**
- **INSTAGRAM_VERIFY_TOKEN**
- **INSTAGRAM_TEST_SCOPES** — Optional. See [Test accounts](#test-accounts).

<details>
<summary>
Configure the Instagram app
</summary>

1. Within the App Dashboard
2. Go to Instagram > API setup with Instagram login
3. Copy the following values:
   - **Instagram app ID** → **INSTAGRAM_APP_ID**
   - **Instagram app secret** → **INSTAGRAM_APP_SECRET**

### Configure webhooks

4. Set the **Callback URL** to:
   `https://{SUPABASE_PROJECT_ID}.supabase.co/functions/v1/instagram-webhook`
5. Choose a secure token for **INSTAGRAM_VERIFY_TOKEN** → Set it as the **Verify
   token**, but **do not** click **Verify and save** yet!
6. Ensure your Edge Functions environment variables are up-to-date
   - If you configured secrets directly in your Supabase dashboard, no further
     action is needed at this point
   - If you set secrets via GitHub Actions, re-run the _Release_ action now to
     deploy them to your Edge Functions
7. Click **Verify and save**

### Set up Instagram business login

8. Click **Business login settings**
9. Set the following fields:
   - OAuth redirect URIs: `{PUBLIC_URL}/oauth/instagram`. It is the only one:
     the in-app connect and the onboarding links both come back to it.
   - Deauthorize callback URL:
     `https://{SUPABASE_PROJECT_ID}.supabase.co/functions/v1/instagram-management/deauthorize`
   - Data deletion request URL:
     `https://{SUPABASE_PROJECT_ID}.supabase.co/functions/v1/instagram-management/data-deletion`
10. Click **Save**

> Note that `PUBLIC_URL` is _your_ app/UI public domain. For example, mine is
> https://web.openbsp.dev.

</details>

## App review

<p>
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="readme/app-review-still.webp">
  <img src="readme/app-review.webp" alt="Bernardo climbs a cliff" width="100%">
</picture>
</p>

> [!NOTE]
> You can skip this step if you're a direct developer who only builds for your
> own WhatsApp/Instagram businesses and don't plan to create solutions for
> clients.

1. App review > Permissions and Features
2. Request advanced access for permissions
   - **WhatsApp**
     - `whatsapp_business_management`
     - `whatsapp_business_messaging`
   - **Instagram**
     - `instagram_business_basic`
     - `instagram_business_manage_messages`
     - `instagram_business_manage_comments`
     - `instagram_business_content_publish`
     - `instagram_business_manage_insights`
3. App review > Requests > Click **Next**

### Test accounts

Meta grants a permission it hasn't approved for your app only to accounts with a
role on the app. If you connect other people's accounts, tell OpenBSP which
permissions those are, and it asks only test accounts for them:

- **Instagram**: list them, comma separated, in the **INSTAGRAM_TEST_SCOPES**
  secret. For example,
  `instagram_business_content_publish,instagram_business_manage_insights`. Left
  empty, every account is asked for all of them.
- **WhatsApp**: Meta sets the permissions in a Facebook Login for Business
  configuration, not in the login. Create a second configuration with the ones
  you are testing, and set its ID in the UI's **VITE_FB_LOGIN_TEST_CONFIG_ID**.

Then connect the test account with **Advanced options** > **Test account** on:
to try the permission, to make the API call the review asks for, or to record
the screencast.

Once Meta approves a permission, take it off the list. The accounts already
connected are told there are new permissions, and connecting them again grants
them. When a new version of OpenBSP asks for a new permission, list it before
updating.

### Allowed usage

<details>
<summary>
whatsapp_business_management
</summary>

#### Description

We request this permission to read and/or manage WhatsApp business assets we own
or have been granted access to by other businesses.

#### Screen recording

https://github.com/user-attachments/assets/dd064fd6-b06c-4fff-986e-578269fdf6d2

</details>

<details>
<summary>
whatsapp_business_messaging
</summary>

#### Description

We request this permission to view, manage and respond to messages.

#### Screen recording

https://github.com/user-attachments/assets/7e0394c8-0d08-4048-8a02-ca215c365a49

</details>

<details>
<summary>
instagram_business_basic
</summary>

#### Description

We are requesting instagram_business_basic permission as a dependent permission
for instagram_business_manage_messages.

#### Screen recording

https://github.com/user-attachments/assets/bc7a0ac7-7522-4c29-abc4-fe638fe7dc38

</details>

<details>
<summary>
instagram_business_manage_messages
</summary>

#### Description

We request this permission to view, manage and respond to messages.

#### Screen recording

https://github.com/user-attachments/assets/d86cf719-250d-4e3d-8c15-873daa6707d6

</details>

<details>
<summary>
instagram_business_manage_comments
</summary>

#### Description

We request this permission to show the comments on a business's posts and reels
in its inbox, and to answer them: in public, under the comment, or in private,
with a direct message to the person who commented.

#### Screen recording

https://github.com/user-attachments/assets/b7232324-8769-4914-87c2-8b8db804147a

</details>

<details>
<summary>
instagram_business_content_publish
</summary>

#### Description

We request this permission to publish posts, reels and stories on a business's
Instagram account from its inbox, now or scheduled.

#### Screen recording

https://github.com/user-attachments/assets/8c07c344-5039-4b8d-80a2-ca9eb81163d7

</details>

<details>
<summary>
instagram_business_manage_insights
</summary>

#### Description

We request this permission to show a business how its Instagram account and its
posts do: followers, views, reach and interactions, day by day and post by post,
and who follows it.

#### Screen recording

https://github.com/user-attachments/assets/f57c6280-2fb9-4e6a-ba56-68b1e8c0f456

</details>

## TikTok integration

<p>
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="readme/tiktok-still.webp">
  <img src="readme/tiktok.webp" alt="Paper planes fly around the TikTok tower" width="100%">
</picture>
</p>

OpenBSP connects TikTok accounts through two APIs of TikTok API for Business,
each with an access of its own to apply for:

- **Accounts API**: posts, comments and metrics. The account publishes videos
  and photos, now or scheduled. Comments on its posts arrive each in its post's
  publication and in the commenter's chat, and the team likes them and answers
  them in public, under the comment, or comments on the post; AI agents leave
  comments alone.
- **Business Messaging API**: customers' direct messages arrive in the inbox,
  and the team or an AI agent answers them.

> [!IMPORTANT]
> TikTok sets these limits on direct messages:
>
> - The account needs Advanced Access or to be a Verified Business Account
>   ([account levels](https://ads.tiktok.com/resources/help/article/about-tiktok-account-entitlements)).
> - Accounts registered in the EEA, Switzerland or the UK can't use them, and
>   those registered in the US need a second review of your company.
> - The customer writes first. The account can then send 10 messages in 48
>   hours; after each reply of the customer, any number for 48 hours, and 3 more
>   past them.

#### Secrets

- **TIKTOK_APP_ID**
- **TIKTOK_APP_SECRET**
- **TIKTOK_TEST_SCOPES** — Optional. The scopes your app wasn't granted (see
  [Create the app](#create-the-app-posts-comments-and-metrics)).

<details>
<summary>
Configure the TikTok app
</summary>

TikTok reviews four applications, in this order. The last two are only for
direct messages:

| Application                                               | Where                   | TikTok's estimate                           |
| --------------------------------------------------------- | ----------------------- | ------------------------------------------- |
| Developer profile                                         | Developer portal        | 3 business days                             |
| Accounts API Access Application Form, then the app itself | A form, then the portal | 2 to 3 business days                        |
| Data Security and Privacy Review Intake Form              | A form                  | The next one arrives within 10 working days |
| Third-Party Due Diligence Questionnaire                   | By email                | 2 to 4 weeks                                |

After them come one step through TikTok's API, only for publishing, and the
webhooks, which OpenBSP sets up on its own.

### Register as a developer

TikTok takes companies, not individual developers. In the
[developer portal](https://business-api.tiktok.com/portal), **Become a
Developer** asks for:

- An email on your company's domain. Personal addresses are rejected.
- The user type: **Technology Company** if you connect other businesses'
  accounts, **Direct Advertiser** if only your own.
- The company's name and website. The website must be public without a login, on
  the same domain as the email, and say what the company and the product do.
- How you plan to use TikTok's data and API. A vague answer can be rejected: say
  who you are, what OpenBSP does for your customers and which uses you need.

### Create the app: posts, comments and metrics

1. Fill in the
   [Accounts API Access Application Form](https://bytedance.sg.larkoffice.com/share/base/form/shrlgu4WEvtSXpEDLcCw56u4Rfc)
   **before** submitting the app, and only once. Have at hand:
   - The company's legal name, and a document that proves it or the ID of a
     verified Business Center
   - The email of the developer profile. With another one, TikTok doesn't
     process the form
   - The name you'll give the app
   - The use case (see [below](#the-use-case))
   - A screen recording of the app using the permissions. As you can't connect a
     TikTok account yet, record the same features on Instagram: publishing,
     comments and metrics, as in [these recordings](#allowed-usage). TikTok
     approved OpenBSP's app with an Instagram one
   - How many accounts you expect to connect
2. In the portal, create the app:
   - **App description**: the use case, and whether only your company uses the
     app or other businesses too
   - **Advertiser redirect URL**: OpenBSP doesn't use it.
     `{PUBLIC_URL}/oauth/tiktok` will do
   - **Scope of permission**: **TikTok Accounts**, Business Comment included. If
     you want direct messages, also **Ad Account Management**, **Measurement**
     and **CTM Event Management** (CTX in TikTok's guide), which TikTok asks for
     before it reviews them
3. Upload the **App logo** (JPG or PNG, up to 512 × 512). Without it, whoever
   connects an account sees an error page.
4. Set the **TikTok account holder redirect URL** to
   `{PUBLIC_URL}/oauth/tiktok`. The in-app connect and the onboarding links both
   come back to it. TikTok's guide asks for a final `/`: leave it out, as the
   URL has to match the one OpenBSP sends.
5. Once approved, copy the following values from the app's basic information:
   - **App ID** → **TIKTOK_APP_ID**
   - **Secret** → **TIKTOK_APP_SECRET**
6. Compare the scopes in the portal's **TikTok account holder authorization
   URL** with `SCOPES` in `supabase/functions/_shared/tiktok.ts`, and list the
   ones the URL lacks, comma separated, in **TIKTOK_TEST_SCOPES**: only the
   accounts connected as test accounts are asked for them

#### The use case

The form asks how the app uses the permissions, what a brand gains, and why
TikTok's own apps aren't enough. For example:

> OpenBSP is an inbox where a business and its team manage all their channels.
> The business connects the TikTok account it owns to publish and schedule its
> videos and photos, to read, like and answer the comments on its posts, and to
> see how the account and each post do. The API is needed because TikTok's own
> apps don't show these comments and results next to the business's
> conversations on other channels, where the whole team works.

Keep to the uses
[TikTok authorizes](https://business-api.tiktok.com/portal/docs/accounts-api-overview/v1.3):
the organic presence of the accounts that connect. Ranking creators, and saving
or moving TikTok's content to other platforms, are prohibited and can cost you
the access.

### Apply for direct messages

Business Messaging isn't in the portal's list of permissions: TikTok opens it to
an approved app when your company passes a
[data security and privacy review](https://business-api.tiktok.com/portal/docs/access-to-business-messaging-api/v1.3).

1. Fill in the
   [Data Security and Privacy Review Intake Form](https://bytedance.sg.larkoffice.com/share/base/form/shrlg7vFArGhg9V20neYCEwIKrb),
   only once. Have at hand:
   - The company's legal name, exactly as on its tax documents, and its
     headquarters
   - The website of the product
   - A contact person and their own email, not a shared one, on the company's
     domain. The questionnaire goes there
   - The **App ID**
   - The regions of the accounts you'll connect. Leave the United States out
     unless you need it: it adds a second questionnaire and a contract, and you
     can apply for it later
2. Answer the questionnaire, an email with the subject "TikTok/ByteDance
   Third-Party Due Diligence Questionnaire", and whatever the reviewer asks
   next. The portal doesn't show its progress. TikTok expects:
   - Someone in charge of data privacy, and a public privacy notice
   - Written policies for information security, access control and incident
     response
   - Encryption at rest and in transit, and multi-factor authentication for
     administrators
   - A recent vulnerability scan or penetration test. An ISO 27001 certificate
     or a SOC 2 report speeds it up
   - Data deleted when it is no longer needed. OpenBSP does its part: each
     organization keeps messages for the days it sets (`extra.retention_days`, 1
     to 365), and deleting a contact, an account or the
     [organization](#data-deletion) deletes their messages. Tokens are encrypted
     in Supabase Vault
3. Once approved, the **TikTok account holder authorization URL** lists the
   scopes for messages (`message.list.read`, `message.list.send` and
   `message.list.manage`). Add them to `SCOPES` in
   `supabase/functions/_shared/tiktok.ts` and deploy: OpenBSP doesn't ask for
   them yet. The accounts already connected have to connect again.

### Through TikTok's API: the domain posts come from

Only publishing needs it. TikTok fetches a post's file only from a domain the
app verified it owns, and Storage's links are on Supabase's domain. The UI
([open-bsp-ui](https://github.com/matiasbattocchia/open-bsp-ui), on Cloudflare
Pages) serves them from its own, `{PUBLIC_URL}/media`, which the functions build
from the **APP_URL** secret (default `https://web.openbsp.dev`). Verify that
domain once, or its base domain, which covers its subdomains, with the app's id
and secret:

1. Register the domain:

   ```bash
   curl -X POST 'https://business-api.tiktok.com/open_api/v1.3/business/property/add/' \
     -H 'Content-Type: application/json' \
     -d '{"app_id": "{TIKTOK_APP_ID}", "secret": "{TIKTOK_APP_SECRET}", "url_property_meta": {"property_type": 1, "url": "{DOMAIN}"}}'
   ```

   The answer's `signature` (`tiktok-developers-site-verification=…`) is the
   content of a DNS record.

2. Add a TXT record on the domain with that content, and keep it.
3. Once the record is published, verify it: the same request to
   `/business/property/verify/`. A `property_status` of 1 is verified.
   `GET /business/property/list/?app_id=…&secret=…` lists the app's domains.

### Set up by OpenBSP: the webhooks

TikTok has two webhooks per app, not per account: one for direct messages, one
for comments. They need no setup: the first account connected points them at
this deployment, and the TikTok cron (every 4 hours, wherever accounts are
connected) points any that points nowhere, such as one a new version adds.

One that already points somewhere is left alone, so point them by hand to move
them, when the functions sit behind another host, or when `SUPABASE_URL` is not
a public `https` address (a self-hosted Supabase):

```bash
curl -X POST 'https://{SUPABASE_PROJECT_ID}.supabase.co/functions/v1/tiktok-management/webhook' \
  -H 'Authorization: Bearer {SUPABASE_SERVICE_ROLE_KEY}'
```

Pass `{"callback_url": "…"}` in the body to point them at another host. A `GET`
to the same URL shows where they point. As there is one of each per app, a
second environment (say, a staging project) needs a TikTok app of its own to
receive messages and comments.

</details>

## WhatsApp Web integration (unofficial API)

<p>
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="readme/whatsapp-web-still.webp">
  <img src="readme/whatsapp-web.webp" alt="Bernardo crosses a rope bridge over a dark gorge" width="100%">
</picture>
</p>

If you don't want to go through Meta (app review, business verification, Cloud
API pricing), OpenBSP also supports plain WhatsApp accounts over the **WhatsApp
Web multidevice protocol** via a companion bridge service:
[open-bsp-whatsmeow](https://github.com/matiasbattocchia/open-bsp-whatsmeow).

> [!WARNING]
> This is an unofficial channel: you pair a regular WhatsApp account by QR code
> or pairing code, the phone must stay registered, there are no templates and no
> business features, and the ban risk is on you.

### Self-hosting the bridge

1. Run the bridge next to your OpenBSP stack:

   ```yaml
   # docker-compose excerpt
   services:
     whatsmeow-bridge:
       build: https://github.com/matiasbattocchia/open-bsp-whatsmeow.git
       environment:
         DATABASE_URL: postgres://postgres:postgres@db:5432/postgres
         BRIDGE_TOKEN: <generate a long random secret>
       ports: ["8081:8081"]
   ```

   `DATABASE_URL` can point at the same Postgres as OpenBSP (the bridge keeps to
   its own `whatsmeow` schema) or a separate one. On hosted Supabase use the
   session pooler (port 5432): the bridge does not start behind the transaction
   one (port 6543).

   The bridge posts what it receives to OpenBSP's `SUPABASE_URL`, so it has to
   reach that address.

   The bridge has to be v0.6.0 or later. Upgrade it first and OpenBSP after; to
   go back, OpenBSP first. If it has an `OPENBSP_URL`, keep it: a number paired
   before is delivered there until it is paired again, or a `PATCH` of its
   session moves it.

2. Tell the edge functions where the bridge is (`supabase/functions/.env`
   locally, or `supabase secrets set` on hosted):

   ```bash
   WHATSAPP_WEB_URL=http://whatsmeow-bridge:8081
   WHATSAPP_WEB_TOKEN=<the same secret>
   ```

3. Pair a number: `POST /whatsapp-web-management/sessions` with
   `{organization_id}` returns a QR code string (add `phone_number` to get a
   pairing code instead, and `history_days`, 0 to 180, to bring other than the
   last 30 days of messages); poll
   `GET /whatsapp-web-management/sessions/pending/:session_id` while the user
   scans/types it. Once paired, the number appears as a `whatsapp-web` address
   and conversations flow like any other service.

One bridge instance serves many organizations/numbers, but runs as a single
replica by design (a WhatsApp session is one WebSocket).

## Telegram integration

<p>
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="readme/telegram-still.webp">
  <img src="readme/telegram.webp" alt="Bernardo flies through the night on a paper plane" width="100%">
</picture>
</p>

OpenBSP connects Telegram **user accounts**, not bots, through a companion
bridge service:
[open-bsp-gotd](https://github.com/matiasbattocchia/open-bsp-gotd), the twin of
the WhatsApp Web one. The account's direct chats and groups arrive in the inbox,
and answers go out as the account.

> [!WARNING]
> The bridge signs in as the person, as Telegram's own apps do, under an
> application of yours. Telegram's terms for third-party clients apply, and an
> account that writes to many strangers gets restricted, or banned for good.

### Self-hosting the bridge

1. Register an application at [my.telegram.org](https://my.telegram.org), under
   **API development tools**. Its `api_id` and `api_hash` are for the bridge
   alone: OpenBSP doesn't take them.

2. Run the bridge next to your OpenBSP stack:

   ```yaml
   # docker-compose excerpt
   services:
     gotd-bridge:
       image: ghcr.io/matiasbattocchia/open-bsp-gotd:v0.3.0
       environment:
         PORT: 8082
         DATABASE_URL: postgres://postgres:postgres@db:5432/postgres
         BRIDGE_TOKEN: <generate a long random secret>
         TELEGRAM_APP_ID: <the api_id>
         TELEGRAM_APP_HASH: <the api_hash>
       ports: ["8082:8082"]
       restart: unless-stopped
       stop_grace_period: 30s
   ```

   `PORT` is what makes it listen outside its container.

   `DATABASE_URL` can point at the same Postgres as OpenBSP (the bridge keeps to
   its own `gotd` schema) or a separate one. On hosted Supabase use the session
   pooler (port 5432): the bridge does not start behind the transaction one
   (port 6543).

   The bridge posts what it receives to OpenBSP's `SUPABASE_URL`, so it has to
   reach that address.

   The bridge has to be v0.3.0 or later. With an earlier one, a member who pairs
   a number while a colleague is pairing it gets the colleague's account; those
   before v0.2.1 also deliver the login codes Telegram sends the account, and
   whoever reads its messages could sign in as it.

   A session's keys are the account itself. To keep them encrypted in the
   database, set `SEALER`, as
   [its README](https://github.com/matiasbattocchia/open-bsp-gotd#sealing) says.

3. Tell the edge functions where the bridge is (`supabase/functions/.env`
   locally, or `supabase secrets set` on hosted):

   ```bash
   TELEGRAM_URL=http://gotd-bridge:8082
   TELEGRAM_TOKEN=<the BRIDGE_TOKEN>
   ```

One bridge instance serves many organizations/accounts, but runs as a single
replica: Telegram ends a session that two processes use at once.

### Connecting an account

In the web app, add a Telegram account under Integrations, by QR code (in
Telegram, Settings → Devices → Link Desktop Device) or by phone number, with the
code Telegram sends. An account with two-step verification is asked for its
password too, which is used that once and not kept.

Through the API, signed in as a member (an API key can't):

1. `POST /telegram-management/sessions` with `{organization_id}` returns a
   `session_id` and a QR code string; add `phone_number` to have Telegram send a
   code instead, and `history_days` for another stretch of the past than 30 days
   (0 for none).
2. Poll
   `GET /telegram-management/sessions/pending/:session_id?organization_id=…`
   until its `status` is `paired`. The QR code changes, so show the latest.
3. `POST` to that same path what the `status` asks for: `{code}` on
   `needs_code`, or `{resend: true}` for another one; `{password}` on
   `needs_password`.

Once paired, the account appears as a `telegram` address and conversations flow
like any other service. What is particular to it:

- **Addresses are Telegram's ids,** not phone numbers, for the account and its
  contacts. The account's number is in `extra.phone_number`; a contact's too,
  when Telegram shows it. A group's or a channel's starts with `-`.
- **To write to somebody first,** use their number, `+5491155551234`, or their
  `@handle`. What they answer lands in the same conversation, unless the account
  had one with them already, which goes on there.
- **Of the channels, only those the account runs arrive,** not the ones it
  follows.
- **The past is as much as you ask for when connecting:** from none to 180 days,
  30 unless you say otherwise. It arrives the latest conversation first, and
  counts as read. Its files are named, and not brought.
- **The chats where Telegram hands out login codes never arrive.**
- **A text takes up to 4096 characters,** a file's caption 1024.

## Slack integration

<p>
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="readme/slack-still.webp">
  <img src="readme/slack.webp" alt="Tents on the beach at sunset" width="100%">
</picture>
</p>

Slack is OpenBSP's first **intra-org** channel. It connects two ways, and a
workspace may use either or both:

- **As a member** (`xoxp` user token) — each member connects their own account.
  Their DMs, group DMs and channels mirror into OpenBSP, visible only to them
  and whoever else is in that conversation on Slack. Messages sent from OpenBSP
  post genuinely as them. There is no role bypass: owners and admins cannot read
  a member's conversations.
- **As a bot** (`xoxb` bot token) — the workspace-wide install, and the direct
  equivalent of connecting a shared WhatsApp number. Everything the bot is in
  belongs to the whole organization, private channels included; being invited is
  the sanctioning act. Messages with no member behind them (API keys,
  automations, AI agents) go out as the bot.

Both land in the same conversations, so a channel holding the bot and a member
is org-wide, while that member's DMs stay private. Editing, deleting, reacting,
threads and files all flow in either direction.

### Create the Slack app

The app's configuration is version-controlled in
[`slack-app-manifest.yaml`](./slack-app-manifest.yaml) — scopes, event
subscriptions and settings, with the reasoning inline. It is the source of
truth; the steps below say what to do with it.

1. Create an app at [api.slack.com/apps](https://api.slack.com/apps) with **From
   an app manifest**, and paste `slack-app-manifest.yaml` after replacing the
   `<ui-host>` and `<project-ref>` placeholders. The manifest declares both user
   and bot scopes; a `mode=user` install still requests only the user ones (see
   "Connecting members"). Bot event subscriptions are commented out on purpose —
   read the note above them before enabling.
2. Check the OAuth **redirect URL** matches your UI's callback, and that **Event
   Subscriptions** verified your `slack-webhook` URL (Slack pings it with a
   `url_verification` challenge, which the function answers).
3. Keep the scope lists in sync with `USER_SCOPES` / `BOT_SCOPES` in
   `supabase/functions/_shared/slack.ts` whenever either changes.
4. Set the edge function secrets:

   ```bash
   SLACK_CLIENT_ID=<from Basic Information>
   SLACK_CLIENT_SECRET=<from Basic Information>
   SLACK_SIGNING_SECRET=<from Basic Information>
   SLACK_APP_TOKEN=<xapp- app-level token>
   ```

   `SLACK_APP_TOKEN` lets the webhook resolve the full list of installed members
   when a brand-new channel/DM shows up (`apps.event.authorizations.list`).
   Generate it under **Basic Information → App-Level Tokens** with the
   `authorizations:read` scope.

### Connecting

`GET /slack-management/authorize-url?redirect_uri=…&mode=` composes the OAuth
URL. `mode` is `user` (default), `bot` or `both` — they map to Slack's
`user_scope` and `scope`, and one flow can carry both. The callback exchanges
the code via `POST /slack-management/connect` (user JWT; API keys cannot own a
connection). Connecting runs the initial sync: the workspace directory becomes
contacts, and the conversations of whatever connected — the member's, or the
bot's — become conversations. After that the webhook keeps up.

`POST /slack-management/sync` re-syncs. `DELETE /slack-management/connect`
disconnects: the token is revoked and cleared, but history stays readable,
frozen, until reconnect.

Address rows per workspace: the **anchor** (`T…`, ownerless) holds the bot token
if there is one and is what conversations hang off; a **personal** row (`T…:U…`)
per connected member holds their user token. An org may install only the bot and
never connect a member — then the bot token serves every workspace read.

One Slack workspace maps to one organization. Token rotation is enabled: rotated
tokens refresh inline on send and via the `/slack-management/refresh-tokens`
cron.

## Architecture

New to Supabase? It's a hosted Postgres that serves your tables over a REST and
realtime API, runs Edge Functions (Deno) and handles sign-in and file storage.
OpenBSP has no other backend: its logic is SQL triggers and Edge Functions, and
every client, the web app included, reads and writes the tables through that
API.

This is how a WhatsApp message travels. The other channels work much the same,
with their own `<service>-webhook`, `<service>-dispatcher` and
`<service>-management` functions.

```mermaid
flowchart LR
  in([WhatsApp]):::service
  webhook[whatsapp-webhook]:::function
  clients[UI, API, MCP, CLI]:::client
  messages[(messages)]:::table
  agent[agent-client]:::function
  provider([AI provider]):::service
  sends[(dispatch_queue)]:::table
  dispatcher[whatsapp-dispatcher]:::function
  out([WhatsApp]):::service
  deliveries[(webhook_deliveries)]:::table
  deliverer[webhook-deliverer]:::function
  server([Your server]):::service
  media[media-preprocessor]:::function

  in --> webhook --> messages
  clients <--> messages
  messages <-.-> agent <--> provider
  messages -.-> sends -.-> dispatcher --> out
  messages -.-> deliveries -.-> deliverer --> server
  messages <-.-> media

  classDef service fill:#d9ead3,stroke:#6aa84f,color:#000
  classDef function fill:#f4cccc,stroke:#cc4125,color:#000
  classDef table fill:#cfe2f3,stroke:#3d85c6,color:#000
  classDef client fill:#fff,stroke:#666,color:#000
```

Green is outside OpenBSP, red are Edge Functions, blue are tables, and dotted
lines are what the database starts by itself.

1. WhatsApp calls `whatsapp-webhook`, which stores the message in `messages` and
   its file in Storage.
2. Triggers on `messages` hand it on: a file to `media-preprocessor`, which adds
   its description and transcription, and a contact's message to `agent-client`.
   A call that doesn't reach the agent is repeated every minute, up to ten
   times.
3. `agent-client` builds the conversation, asks the AI provider and writes the
   answer in `messages`.
4. An outgoing message, from an agent, a person in the app or an API call, waits
   in `dispatch_queue`. Every second, `whatsapp-dispatcher` sends the ones due,
   at the rate the account takes. One that fails for the moment is tried again
   for 12 hours.
5. WhatsApp's receipts (sent, delivered, read) come back through
   `whatsapp-webhook`, into the message's `status`.
6. What changed goes out too: to the web app through Supabase Realtime, and to
   your webhooks through `webhook_deliveries` and `webhook-deliverer`.

### Edge Functions

| Function              | What it does                                                                                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `whatsapp-webhook`    | Takes what the [Cloud API](https://developers.facebook.com/docs/whatsapp/cloud-api) sends: messages, receipts, past chats, and changes to templates and accounts    |
| `whatsapp-dispatcher` | Sends messages, read receipts and typing indicators through the Cloud API                                                                                           |
| `whatsapp-management` | Connects accounts and manages their templates, through the [Business Management API](https://developers.facebook.com/docs/whatsapp/business-management-api)         |
| `agent-client`        | Answers as an AI agent, tools included, over [Chat Completions](https://platform.openai.com/docs/api-reference/chat) or [Open Responses](https://openresponses.org) |
| `media-preprocessor`  | Describes and transcribes files, for agents to read                                                                                                                 |
| `webhook-deliverer`   | Posts changes to your webhooks, signed, and tries again the ones that fail                                                                                          |
| `mcp`                 | The [MCP server](#mcp)                                                                                                                                              |
| `notifications`       | Sends the emails                                                                                                                                                    |
| `billing`             | Plans, checkouts and charges; `dodo-webhook` takes the payments' results                                                                                            |
| `storage-gc`          | Deletes the files that nothing holds anymore                                                                                                                        |

The rest runs on a schedule (`pg_cron`): the two queues every second, campaigns
and the deletion of old messages every minute, invoices every hour.

### Database models

These are the main tables. Every column is in the API reference:
`npx @openbsp/cli docs`.

**The organization**

- **organizations**: the tenant. Everything else belongs to one.
- **agents**: its members, each an auth user with a role, and its AI agents.
- **invitations**: offers to join it, by email.
- **api_keys**: keys to its data, each with a role.
- **webhooks**: where its changes are posted.
- **logs**: errors and warnings, such as the ones Meta reports.

**Its accounts**

- **organizations_addresses**: the connected accounts, such as a WhatsApp
  number.
- **onboarding_tokens**: the links that connect a customer's account.
- **whatsapp_templates**: a copy of the templates each account has at Meta.

**Its chats**

- **conversations**: the chat of an account with an address, such as a phone
  number or a group. Its `type` says which: `direct`, `group`, `channel`,
  `broadcast` or `publication` (a post with its comments).
- **conversations_agents**: the members in it, for the chats that not everyone
  in the organization sees, such as Slack's and the internal ones.
- **messages**: what was said, by whom, and what became of it. A contact's has a
  `sender_address`; yours don't, and `agent_id` is the member or AI agent who
  wrote them.
- **contacts_addresses**: whom each account talks with, by address, with the
  name WhatsApp gives. The services write them, not members.
- **contacts**: the people that members keep: a name, notes and their addresses,
  on any channel.

**Its campaigns**

- **campaigns**: a WhatsApp template sent to many, as fast as the account and
  the plan allow. It pauses itself, and says why, when the account or the
  template can't send.
- **recipients**: who each campaign goes to, with the template's values, and
  what became of each.

## Local development

Requires Node 🐢 and Docker 🐋.

### Database

```
npx supabase start
```

After editing the schema files, generate a migration

```
npx supabase db diff --use-migra -f <migration_name>
```

(`--use-migra` makes the CLI diff the schema files; without it, it compares
`supabase/migrations` with the database and finds nothing.)

Apply the migration to the local database

```
npx supabase migration up
```

Finally, update the types

```
npx supabase gen types typescript --local > supabase/functions/_shared/db_types.ts
```

### Edge Functions

```
npx supabase functions serve
```

### REST API docs

Fetch the OpenAPI spec from PostgREST (requires the service role key):

```
curl "https://<project-id>.supabase.co/rest/v1/" -H "apikey: <service_role_key>" > openapi.json
```

## Related open-source projects

<p>
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="readme/projects-still.webp">
  <img src="readme/projects.webp" alt="Bernardo climbs a red coral with a light on every branch" width="100%">
</picture>
</p>

### Official (Meta Cloud API)

Connect through Meta's official WhatsApp Business Cloud API. Compliant with
WhatsApp Business policies, production-ready, requires Meta verification.

- [EvolutionAPI/evolution-api](https://github.com/EvolutionAPI/evolution-api) —
  open-source WhatsApp integration API.
- [shridarpatil/whatomate](https://github.com/shridarpatil/whatomate) —
  open-source WhatsApp integration that runs on pure Postgres — a great
  alternative to OpenBSP if you don't want to use Supabase.

### Unofficial (WhatsApp Web)

Reverse-engineered WhatsApp Web protocols. Work without Meta approval and
support personal accounts, but at risk of bans and not suited for high-volume
production.

- [wwebjs/whatsapp-web.js](https://github.com/wwebjs/whatsapp-web.js) — NodeJS
  client library that connects through the WhatsApp Web browser app.
- [WhiskeySockets/Baileys](https://github.com/WhiskeySockets/Baileys) —
  socket-based TS/JavaScript API.
- [rmyndharis/OpenWA](https://github.com/rmyndharis/OpenWA) — free, self-hosted
  WhatsApp API gateway.
- [devlikeapro/waha](https://github.com/devlikeapro/waha) — WhatsApp HTTP API
  with three engines: browser, NodeJS websocket, Go websocket.
- [tulir/whatsmeow](https://github.com/tulir/whatsmeow) — Go library for the
  WhatsApp Web multidevice API.
- [open-wa/wa-automate-nodejs](https://github.com/open-wa/wa-automate-nodejs) —
  NodeJS tool for chatbots with advanced features.

OpenBSP is in the first category. If you need to talk to personal accounts, work
without Meta verification, or prefer a library/SDK to a platform, the projects
in the second category are better fits.

## Acknowledgments

- [@diegoparma](https://github.com/diegoparma) — for years of feedback, design
  input, and being one of the project's earliest power users.
- [@rolox05](https://github.com/rolox05) — first UI, PoC and kickstart partner.

## Community

<p>
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="readme/community-still.webp">
  <img src="readme/community.webp" alt="Bernardo waves from a hammock on a pier at dawn" width="100%">
</picture>
</p>

Questions, ideas, or feedback? Join our
[WhatsApp Community](https://chat.whatsapp.com/Ch6AwZizSDt5quzHodcYh5) or open
an [issue](https://github.com/matiasbattocchia/open-bsp-api/issues). We'd love
to hear from you.
