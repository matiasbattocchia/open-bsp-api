/**
 * Curated API reference for the MCP servers' query tools: the Claude Code
 * plugin's (a resource, `openbsp://api-reference`) and the remote server's.
 * Source: openapi.json definitions + PostgREST docs + Edge Function endpoints.
 */

export const API_REFERENCE = `# OpenBSP API Reference

## PostgREST Query Syntax

All \`/rest/v1/\` endpoints use [PostgREST](https://postgrest.org) syntax.

### Filtering

| Operator | Example | Meaning |
|----------|---------|---------|
| eq | \`?name=eq.John\` | equals |
| neq | \`?status=neq.active\` | not equals |
| gt, gte, lt, lte | \`?created_at=gt.2025-01-01\` | comparisons |
| like | \`?name=like.*john*\` | SQL LIKE (case-sensitive) |
| ilike | \`?name=ilike.*john*\` | SQL ILIKE (case-insensitive) |
| in | \`?status=in.(active,pending)\` | in set |
| is | \`?extra=is.null\` | is null / is not null |

A jsonb column is filtered at a path to one of its values: \`?content->>text=ilike.*hello*\`, with \`->\` stepping into an object on the way (\`?extra->synced->>name=eq.John\`). An operator on the column itself (\`?content=ilike.*hello*\`) is a 404.

### Selecting columns

\`?select=name,address\` — only return these columns.

### Embedding relations (joins)

\`?select=*,messages(id,content,sender_address)\` — embed related table via FK, with column selection.

### Ordering

\`?order=created_at.desc\` — sort descending.
\`?order=name.asc,created_at.desc\` — multi-column sort.

### Pagination

\`?limit=10&offset=20\` — limit and offset.
Or use the \`Range\` header: \`Range: 0-9\` (first 10 rows).

### Insert (POST)

\`POST /rest/v1/messages\` with JSON body. Add \`Prefer: return=representation\` header to get the created row back.

### Update (PATCH)

\`PATCH /rest/v1/conversations?id=eq.<uuid>\` with JSON body of fields to update. Always include filter to avoid updating all rows. Add \`Prefer: return=representation\` to get updated rows.

### Delete (DELETE)

\`DELETE /rest/v1/conversations?id=eq.<uuid>\`. Always include filter.

### Counting

Add header \`Prefer: count=exact\` to get a total count in the response Content-Range header.

### Single row

Add header \`Accept: application/vnd.pgrst.object+json\` to get a single object instead of an array (404 if not found).

---

## Table Schemas

All tables are scoped by \`organization_id\` via Row Level Security (RLS).

**Which organization:** a call that names none is made in the one you work in: \`organization_id\` is added for you, as a filter (\`organization_id=eq.<uuid>\`) or in the body of a new row or of an Edge Function. For another of the user's, give its \`organization_id\` yourself. Only \`organizations\` lists them all.

**Services** (the \`service\` enum): whatsapp (Cloud API), whatsapp-web, instagram, tiktok, slack, telegram, local (the team's internal chat); discord and teams are reserved.
Addresses are the service's own ids: a phone number or a group JID (\`…@g.us\`) on whatsapp-web; a phone number on whatsapp (whose account address is Meta's phone number ID); an Instagram-scoped user id; TikTok's ids; Slack team, user and channel ids; Telegram's user ids, digits that are not a phone number, and its groups' and channels', which start with \`-\`.

### organizations
| Column | Type | Notes |
|--------|------|-------|
| id | uuid | PK, default: gen_random_uuid() |
| name | text | required |
| extra | jsonb | org settings (media_preprocessing, error_messages_direction, retention_days), at most 64 KB as JSON text; media preprocessing's Google key goes in \`vault\`, refused here |
| vault | jsonb | its secrets, kept encrypted: media preprocessing's Google key, \`{"media_preprocessing": {"api_key": "<key>"}}\` (null removes it; absent, OpenBSP's key is used and billed); reads \`true\` for each one held |
| decrypted_vault | jsonb | their values, for admins and owners; not in \`*\`, select it: \`select=*,decrypted_vault\` |
| created_at | timestamptz | default: now() |
| updated_at | timestamptz | default: now() |

**Creating one:** a person creates it, not an API key: \`POST /rest/v1/organizations\` with \`{"id": "<a uuid you make>", "name": "<name>"}\` and no \`Prefer: return=representation\`. Its creator becomes its owner, and the row is readable only once that membership exists, so asking for it back is refused.

**Retention:** \`extra.retention_days\` is how many days messages and logs are kept, counted from when each was stored: a whole number from 1 to 365. A new organization starts at 90. It can be changed but not removed (a 403): only the system keeps an organization's messages for ever. Past it, a message is deleted, with its files when nothing else holds them and its conversation when no message is left.

**Deleting** an organization, owners only, \`DELETE /rest/v1/organizations?id=eq.<id>\`, once its accounts are disconnected and its invoices paid (a 409 otherwise): it is gone from the API at once, and its data (messages, contacts, members, files) is deleted in the background. Its invoices and payments are kept. An organization that has had no connected account, no member signing in, no paid plan and no unpaid invoice for 90 days is deleted the same way.

### contacts_addresses
Each account's address book as its service tells it, kept by the webhooks and syncs; members read it, admins erase a contact. A contact is filed when the service names them: a message from or to them, or an entry of an address book the service syncs (\`extra.synced\`: the one a WhatsApp number shares with the WhatsApp Business app, a Slack workspace's directory). To reach a new contact, send them a message: its conversation is created with it.
| Column | Type | Notes |
|--------|------|-------|
| organization_id | uuid | PK, FK → organizations.id |
| organization_address | text | PK, FK → organizations_addresses (the connection whose address book this entry belongs to) |
| service | service | PK |
| address | text | PK (the contact's address on the service) |
| extra | jsonb | display name lives here: extra.synced.name (saved address-book name) or extra.name (the contact's own push name or profile name); extra.username on instagram/tiktok/telegram; extra.phone_number on telegram, when Telegram shows it |
| status | text | default: active |
| created_at | timestamptz | default: now() |
| updated_at | timestamptz | default: now() |
| deleted_at | timestamptz | set by an admin's delete: the contact is no longer listed, and their messages go in the background |
| erased_at | timestamptz | when the last erasure finished; the contact is listed again once the service writes them after it |

**Erasing a contact** (a person's request to be forgotten): admins \`DELETE /rest/v1/contacts_addresses?service=eq.<service>&address=eq.<address>\` (add \`organization_address\` for one account only). The contact is gone from the API, like a deleted account; the row stays in the database as the record of the request, \`deleted_at\` set and \`extra\` emptied, and webhooks get it as an update. In the background, usually within minutes, the messages stored until then go: their chat, what they wrote in the account's groups and channels, and their comments, with the conversations left empty and their files once nothing holds them; then \`erased_at\` is set. Once it is, the service writing the contact again (their message, a status, a sync) clears \`deleted_at\`: what comes then is kept, and another delete erases it too. The organization's own \`contacts\` entry is its to delete.

**WhatsApp addresses:** a contact's address is their phone number (digits, country code first) or, when WhatsApp hides the number of a user with a username, the user ID it gives instead (a BSUID, e.g. \`US.13491208655302741918\`). \`extra\` keeps \`phone_number\`, \`bsuid\` and \`username\`. Either kind of address sends the same way. An Argentine mobile typed without its 9 (\`54\` and ten digits) is filed as WhatsApp names its user, \`549\` and the ten. A Brazilian mobile typed with a 9 its user's WhatsApp ID goes without keeps the typed address: the first send records WhatsApp's number in \`extra.phone_number\`, and what the person sends from it lands in the same contact and conversation (whatsapp and whatsapp-web).

**Telegram addresses:** a contact's address is their user id. Somebody the account has not met has none it knows: write to their number, \`+5491155551234\`, or to their \`@handle\` (digits alone are an id). That address stays theirs: the first send records their id in \`extra.user_id\`, and what they answer lands in the same contact and conversation, unless they had a chat under their id already, which goes on there.

### contacts
The organization's contacts, kept by its members: a person or an entity, and the addresses that reach them. Nothing links a contact to contacts_addresses: it finds them by what its addresses say, so it can hold an address no account has seen yet, and an address can be in two contacts.
| Column | Type | Notes |
|--------|------|-------|
| id | uuid | PK, default: gen_random_uuid() |
| organization_id | uuid | FK → organizations.id |
| name | text | required, at most 200 characters |
| addresses | jsonb | a list of at most 50, default: [] (see below) |
| notes | text | at most 4,000 characters |
| created_at | timestamptz | default: now() |
| updated_at | timestamptz | default: now() |

**A contact's addresses** are of three kinds, each telling what it is by its keys:
- \`{"phone": "5491133525396"}\`: a number, which reaches the person on whatsapp and on whatsapp-web. It is kept as digits, country code first (anything else is dropped, and an Argentine mobile without its 9 gets it), and is a contact address whose \`address\` or \`extra.phone_number\` is that number.
- \`{"service": "instagram", "address": "<id>"}\`: the service's own id, a contact address's \`address\`.
- \`{"service": "instagram", "username": "baile.y.vino"}\`: a handle, kept lowercase without the @, a contact address's \`extra.username\`. A handle can change, or pass to someone else.

An address given twice is kept once. The contacts holding an address: \`GET /rest/v1/contacts?addresses=cs.[{"phone":"5491133525396"}]\`.

### conversations
| Column | Type | Notes |
|--------|------|-------|
| id | uuid | PK, default: gen_random_uuid() |
| organization_id | uuid | FK → organizations.id |
| service | service | |
| organization_address | text | the account that holds it |
| address | text | the peer: individual or group/channel address; a publication's own id |
| external_id | text | a publication's post id on the service, once published |
| name | text | group/channel name |
| type | text | direct, group, channel, broadcast, publication (one of the account's posts) |
| extra | jsonb | at most 16 KB as JSON text. On a WhatsApp Web or Telegram group: \`announce\`, only its admins may write; \`admin\`, the account is one |
| created_at | timestamptz | default: now() |
| updated_at | timestamptz | default: now() |

### messages
| Column | Type | Notes |
|--------|------|-------|
| id | uuid | PK, default: gen_random_uuid() |
| organization_id | uuid | FK → organizations.id |
| conversation_id | uuid | FK → conversations.id |
| service | service | |
| organization_address | text | |
| content | jsonb | message content (see content structure below) |
| status | jsonb | delivery status |
| agent_id | uuid | FK → agents.id |
| external_id | text | provider message ID, unique within the organization |
| conversation_address | text | the peer: individual or group/channel address |
| sender_address | text | the contact who authored it (ties to contacts_addresses); null = the account itself spoke (sends, echoes, internal) |
| timestamp | timestamptz | default: now() |
| created_at | timestamptz | default: now() |
| updated_at | timestamptz | default: now() |

**Message content structure:**
\`\`\`json
{
  "version": "1",
  "type": "text",
  "kind": "text",
  "text": "Hello!"
}
\`\`\`

Types: text, file, data. Kinds vary by type (text: text/caption; file: audio/image/video/document/sticker; data: location/contacts/reaction/share/comment/post/poll/template/interactive/button/media_placeholder/unsupported).

**Button and list replies (WhatsApp):** a contact's tap on a button or a list row arrives as \`kind: "interactive"\`, WhatsApp's object in \`data\` (\`{"type": "button_reply", "button_reply": {"id", "title"}}\` or \`{"type": "list_reply", "list_reply": {"id", "title", "description"}}\`); a tap on a template's quick-reply button as \`kind: "button"\`, \`data\` \`{"payload", "text"}\`.

**Files:** a contact's file is stored when it arrives: its \`file.uri\` is \`internal://media/<path>\`. One that could not be stored arrives as \`kind: "media_placeholder"\`, \`status.errors\` saying why. Download a stored file with the same headers as any request, \`GET /storage/v1/object/authenticated/media/<path>\`, or get a link that needs none: \`POST /storage/v1/object/sign/media/<path>\` with \`{"expiresIn": 3600}\` answers \`{"signedURL": "/object/sign/media/<path>?token=…"}\`, served under \`/storage/v1\`. To send a file, its path is \`organizations/<org>/attachments/<hash>\`, \`<hash>\` being the SHA-256 of its bytes in base64url without padding (43 characters), so the same file always has the same path. Check first, \`HEAD /storage/v1/object/authenticated/media/<path>\`: a 200 means it's stored; otherwise upload it, \`POST /storage/v1/object/media/<path>\` with its bytes and \`content-type\` (a 409 means another upload stored it first). Files are never replaced: don't send \`x-upsert\`. Then send \`internal://media/<path>\` (WhatsApp also takes an https URL). A file sent many times, such as a catalog, can instead have a name you choose, \`organizations/<org>/files/<name>\`; it can't be replaced either, so a new version takes a new name. Uploads go to \`attachments/\` or \`files/\`, any other path is refused. The server keeps what AI makes (a document's transcript, an agent's query results) in \`artifacts/\` and profile pictures in \`pictures/\`, named by their bytes too. An attachment or artifact goes a day after no message holds it any more, a picture once no message or profile does; a named file stays until deleted, \`DELETE /storage/v1/object/media/<path>\`.

**Edits and deletes:** an edit replaces a message's \`content.text\` and \`content.mentions\`, on Telegram its \`content.file\` too when it brings another that could be stored (otherwise a file already stored stays), and stamps \`status.edited\`; a delete stamps \`status.deleted\` and leaves the content. Either can arrive before its message: until the message does, its row holds the edit's text, or nothing (\`content\` \`{}\`) for a delete.

**Comments (Instagram, TikTok):** a comment on one of the account's posts is filed in the post's publication (a conversation of type \`publication\`, its first message the post), with \`sender_address\` its author and, for a reply, \`content.re_message_id\` the comment it answers. A TikTok comment that is a picture is a file (\`"type": "file", "kind": "comment"\`), any words in \`text\`; a sticker comes with an empty text, all TikTok says of it. A contact's chat is their direct conversation's messages plus their comments and the account's answers under them — three reads, merged by \`timestamp\`:
1. \`GET /rest/v1/messages?conversation_id=eq.<direct id>\`
2. \`GET /rest/v1/messages?organization_id=eq.<org>&organization_address=eq.<account>&sender_address=eq.<contact>&content->>kind=eq.comment\` (their comments)
3. \`GET /rest/v1/messages?conversation_id=in.(<their comments' conversations>)&sender_address=is.null&content->>kind=eq.comment&content->>re_message_id=in.(<their comments' external_ids>)\` (the answers)
To answer a comment in public, insert a message with \`{"type": "data", "kind": "comment", "data": {}, "text": "...", "re_message_id": "<the comment's external_id>"}\` in the comment's conversation; without \`re_message_id\`, in a publication, it is a comment on the post. On Instagram a comment also opens a window for one DM to its author (7 days): a plain text in their direct conversation, which the dispatcher addresses to their latest comment when their window is closed.
To like a comment (TikTok only), insert a reaction in the comment's conversation: \`{"type": "data", "kind": "reaction", "data": {"action": "added", "unicode": "❤️"}, "re_message_id": "<the comment's external_id>"}\`; \`"action": "removed"\` takes the like back. TikTok takes no other emoji there, and tells of no likes given in its app.
\`content.internal: true\` marks a record-only row (AI tool traces, errors): never dispatched, not part of the conversation.
\`content.campaign_id\` marks a campaign's message (see campaigns): it doesn't date its chat, so a chat list leaves it out of the order, and a chat only a campaign wrote to shows once the contact answers.

**Text limits:** an outgoing text (or caption) longer than its service sends is refused at insert — whatsapp 4096 (caption 1024), instagram 1000, tiktok 6000, slack 40000, whatsapp-web 65536, telegram 4096 (caption 1024) characters; a post's caption 2200. \`POST /rest/v1/rpc/text_limit\` with \`{"service": "...", "type": "text"|"file"|"post"}\` returns it. Split longer texts into several messages.

**Read receipts and typing:** to show a contact their message was read, or that an answer is being typed, set it on their message: \`PATCH /rest/v1/messages?id=eq.<id>\` with \`{"status": {"read": "<now>", "typing": "<now>"}}\` (either or both; \`status\` merges into what is there). It goes out when set within the last 60 seconds: read and typing on WhatsApp (where typing also marks the message read), Instagram, WhatsApp-Web and Telegram; read on TikTok; neither on Slack. On Telegram, what the account reads on another device comes as \`status.read\` keyed by the account's own address.

### organizations_addresses
| Column | Type | Notes |
|--------|------|-------|
| organization_id | uuid | PK, FK → organizations.id |
| service | service | PK |
| address | text | PK (the account's id on the service) |
| agent_id | uuid | owner of a personal account; null = the org's shared inbox |
| extra | jsonb | whatsapp: phone_number, verified_name, waba_id, and where the number stands with Meta, read daily and on its webhooks, each \`{"value", "timestamp"}\` (since when Meta says it): quality_rating (GREEN, YELLOW, RED), throughput (STANDARD, HIGH), messaging_limit (TIER_250 … TIER_UNLIMITED: the contacts its business portfolio may start a conversation with a day); instagram/tiktok: username, name, and its permissions: scopes (granted), requested_scopes (asked for when it connected; asked and not granted = declined); slack: team_name; telegram: phone_number, its address being a user id; instagram, tiktok and slack: new_scopes, the permissions OpenBSP asks for now and didn't when the account connected (features added since), which connecting it again grants |
| vault | jsonb | the account's credentials held, as \`true\` per key: access_token, refresh_token |
| decrypted_vault | jsonb | their values, for owners (null on a member's personal account), when selected: \`select=*,decrypted_vault\` |
| status | text | connected, disconnected |
| deleted_at | timestamptz | set by a delete: the account is no longer listed, and its history goes in the background |
| issue | jsonb | what the service broke ({reason, until?, detail?, url?}), null while it works. \`payment\` (WhatsApp): Meta refuses its templates for the account's billing (no payment method, unsettled payments, its currency not set), \`detail\` Meta's words and \`url\` where to fix it; replies within a contact's 24-hour window still go, and the next charged message that goes through clears it |
| created_at | timestamptz | default: now() |
| updated_at | timestamptz | default: now() |

Admins delete a disconnected account (not the \`local\` one): \`DELETE /rest/v1/organizations_addresses?service=eq.<service>&address=eq.<address>\`. Its credentials go at once and it is no longer listed; its conversations, messages, address book, logs, campaigns and metrics go in the background, usually within minutes, and its files once nothing holds them. Connecting it again before that is refused with a 409.

### whatsapp_templates
Read only: the templates of each WhatsApp account's WhatsApp Business Account, kept from Meta (its webhooks, every change through whatsapp-management, a sweep every 6 hours). A template message is checked against and rendered from them. An account's: \`GET /rest/v1/whatsapp_templates?waba_id=eq.<waba_id>&select=name,language,status,category,components\`, its waba_id in the \`extra\` of its organizations_addresses row.
| Column | Type | Notes |
|--------|------|-------|
| organization_id | uuid | PK, FK → organizations.id |
| waba_id | text | PK, the WhatsApp Business Account |
| name | text | PK |
| language | text | PK, e.g. es_AR |
| id | text | Meta's template id |
| status | text | APPROVED, PENDING, REJECTED, PAUSED, DISABLED… |
| category | text | MARKETING, UTILITY, AUTHENTICATION |
| components | jsonb | Meta's HEADER, BODY, FOOTER, BUTTONS, with their variables |
| quality_score | text | GREEN, YELLOW, RED, UNKNOWN, as Meta rates it (the sweep and its quality webhook); null until it does |
| updated_at | timestamptz | |

### campaigns
A WhatsApp template message sent to many: one account, one template, and its recipients, each with their own values. Write it as a draft, add its recipients, then set \`status\` to \`running\`; every minute it sends what the account can, as long as the plan's messages, the business portfolio's daily messaging limit (the account's \`extra.messaging_limit\`) and its own \`daily_batch_size\` allow. Reaching a daily limit or its batch, it waits for the same time the next day (\`start_at\` moves); if Meta raises the portfolio's limit meanwhile, it goes on at once. It pauses itself, saying why in \`logs\` and emailing who made it (the admins and owners when an AI agent did), when the account is disconnected or can't send, the template is no longer approved, the plan's messages ran out, the quality rating of the number or the template dropped below what it was when the campaign started or last resumed, \`stop_rate_threshold\` percent of the contacts it reached since then (5 of them at least) stopped the account's marketing messages after theirs, or one of its messages fails for what isn't its recipient's doing: Meta refusing the account or the template (Meta's words, with the link to fix it: no payment method or unsettled payments, a lock, a policy block, the token, the template paused), a wait Meta kept asking for over 12 hours, a failure on the way — even once done, as those come after; set it \`running\` again to resume. Pausing holds what was about to go, and resuming sends it, the messages that failed that way included: nobody is lost to them. What fails for its recipient (not on WhatsApp, their marketing stopped) stays failed. Canceling fails what was held. Its messages carry \`content.campaign_id\`.
| Column | Type | Notes |
|--------|------|-------|
| id | uuid | PK, default: gen_random_uuid() |
| organization_id | uuid | FK → organizations.id |
| service | service | whatsapp (default) |
| organization_address | text | the account it sends from; set while a draft |
| name | text | 1–200 characters |
| content | jsonb | the template message each recipient's is made from, as a message's content: \`{"type": "data", "kind": "template", "data": {"name": "...", "language": {"code": "es_AR"}, "components": [...]}}\`; set while a draft |
| status | text | draft → running ⇄ paused; draft, running or paused → canceled; done once every recipient got their message or was skipped (the campaign's to say). Deleted only when draft, done or canceled |
| logs | jsonb | read only: what happened, oldest first, \`[{"at", "event", "reason"?, "until"?, "quality"?, "messaging_limit"?}]\` — started, paused, resumed, stopped (a daily limit or batch, \`until\` when it goes on; at the portfolio's, \`messaging_limit\` is what it was), continued (that limit went up), done, canceled; started and resumed keep the quality ratings then, \`{"number", "template"}\` |
| start_at | timestamptz | when it sends; null = as soon as it runs. Its days begin at this time of day |
| daily_batch_size | integer | at most so many messages a day; null = what the portfolio's limit allows. With \`daily_batch_ramp\`, the first day's. Changed at any time |
| daily_batch_ramp | integer | a percent, 1–100, with a \`daily_batch_size\`: each day may send this much more than the day before did, never less than \`daily_batch_size\`; a day it sent nothing (paused) starts over. Changed at any time |
| stop_rate_threshold | numeric | a percent, above 0 and up to 100, default 2: it pauses when this share of the contacts it reached since it started or resumed stopped the account's marketing messages after theirs, 5 of them at least. Opt-outs average under 1% of a campaign's messages, and 2% is the common warning line. Changed at any time |
| agent_id | uuid | who made it, FK → agents.id |
| created_at | timestamptz | default: now() |
| updated_at | timestamptz | default: now() |

### recipients
Who a campaign goes to (insert in batches of up to 1,000): added while it is a draft, running or paused (a running campaign sends them within the minute); changed while still \`pending\`, and removed until its message goes out (\`pending\` or \`held\`: what it held fails). One sent or skipped stays, as do a done or canceled campaign's. A number is filed as WhatsApp names its user (digits; an Argentine mobile with its 9). Values that don't fit the template are refused at insert, naming the recipient. How each message went (sent, delivered, read, failed) is its own \`status\`: \`GET /rest/v1/messages?content->>campaign_id=eq.<id>&select=conversation_address,status\`.
| Column | Type | Notes |
|--------|------|-------|
| campaign_id | uuid | PK, FK → campaigns.id (deleted with it) |
| organization_id | uuid | the campaign's, filled in |
| address | text | PK, the phone number (or BSUID) |
| components | jsonb | this recipient's template values, as a template message's \`data.components\`: \`[{"type": "body", "parameters": [{"type": "text", "text": "Ana"}]}]\`; each takes the place of the campaign's of the same type (and, for a button, \`index\`) |
| status | text | read only: pending, queued (its message was made), held (while the campaign is paused: its message waits, or failed for what paused it), skipped |
| reason | text | read only: why it was skipped — the contact stopped the account's marketing messages (a marketing template), its values no longer fit the template, the campaign was canceled |
| message_id | uuid | read only: the message it became; what happened to it is the message's \`status\` |
| created_at | timestamptz | default: now() |
| updated_at | timestamptz | default: now() |

### metrics
Read only: what the service tells of an account and of its posts (Instagram, TikTok), one value per row. A post is read 2 and 7 days after it went out (an Instagram story at 23 hours), an account when it connects, with its last 30 days, and once a day from then on. A day the service still revises is read again into a new row: the newest \`created_at\` is the current value. A post's values: \`GET /rest/v1/metrics?conversation_id=eq.<publication id>&order=created_at.desc\`.
| Column | Type | Notes |
|--------|------|-------|
| id | bigint | PK |
| organization_id | uuid | FK → organizations.id |
| service | service | |
| organization_address | text | the account |
| conversation_id | uuid | the post's publication, FK → conversations.id; null = the account's |
| metric | text | the service's own name: video_views, reach, followers_count |
| dimension | text | what a part of the metric is split by, in the service's own word: age, country, follow_type; null = the total |
| breakdown | text | which part: 18-24, AR, FOLLOWER; null = the total |
| period | text | lifetime (totals as of \`timestamp\`), day (the day starting at \`timestamp\`) |
| value | numeric | |
| unit | text | count, ratio (a share of 1), seconds, milliseconds |
| timestamp | timestamptz | what the value is about |
| created_at | timestamptz | when it was read |

### agents
| Column | Type | Notes |
|--------|------|-------|
| id | uuid | PK, default: gen_random_uuid() |
| organization_id | uuid | FK → organizations.id |
| user_id | uuid | FK → auth.users; null = an AI agent |
| name | text | required |
| role | role | owner, admin, member (default: member) |
| extra | jsonb | AI config (model, api_url, instructions, tools, etc.), at most 128 KB as JSON text; \`api_url\` is \`anthropic\`, \`openai\`, \`google\`, \`groq\` or a provider's URL, and an agent with none, no \`model\` and no key of its own runs on Anthropic's cheapest model; a tool's \`label\` is its own among the agent's (two alike, case, accents and symbols aside, are refused); the provider key and the tools' headers, password and token go in \`vault\`, refused here |
| vault | jsonb | an AI agent's secrets, kept encrypted: the provider's key, \`{"api_key": "<key>"}\` (absent, OpenBSP's is used and billed), and each tool's \`headers\`, \`password\` and \`token\` under its label, \`{"tools": {"<label>": {"headers": {"authorization": "Bearer <token>"}}}}\`. Written like extra (null removes a value); a tool's go with the tool; reads \`true\` for each one held |
| decrypted_vault | jsonb | their values, for admins and owners; not in \`*\`, select it: \`select=*,decrypted_vault\` |
| issue | jsonb | an AI agent on its own provider key that its provider fails: \`failures\`, how many answers in a row, and \`error\`, the last one's; the third is emailed to the admins and owners. Null once it answers or its settings change; read-only |
| picture | text | |
| deleted_at | timestamptz | set when the agent left; null = active |
| created_at | timestamptz | default: now() |
| updated_at | timestamptz | default: now() |

### webhooks
| Column | Type | Notes |
|--------|------|-------|
| id | uuid | PK, default: gen_random_uuid() |
| organization_id | uuid | FK → organizations.id |
| tables | webhook_table[] | of messages, conversations, organizations_addresses, contacts_addresses, logs |
| table_name | webhook_table | deprecated, to be removed: the table of a webhook with one, null with several; writing it sets \`tables\` |
| operations | webhook_operation[] | insert, update; for every table listed (logs: inserts) |
| url | varchar | https (http only to localhost) |
| vault | jsonb | its secrets, kept encrypted: write the token, \`{"token": "<token>"}\` (null removes it), sent as \`authorization: Bearer <token>\`; reads \`true\` for each one held |
| decrypted_vault | jsonb | not in \`*\`, select it: \`select=*,decrypted_vault\` (a write's return takes it beside named columns, not \`*\`: \`select=id,decrypted_vault\`). \`token\`; \`signing_secret\`, \`whsec_…\`, which signs every delivery (see Signing), generated at insert and replaced by \`rotate_webhook_secret\`; \`previous_signing_secret\`, the one before the last rotation, still signing for 24 hours |
| token | varchar | deprecated, removed on 2027-01-06: write \`vault\`, read \`decrypted_vault\` |
| signing_secret_rotated_at | timestamptz | read-only |
| paused_at | timestamptz | set it to pause the deliveries, clear it to resume; set by OpenBSP when the endpoint is gone (410) or failed every delivery for 3 days |
| last_delivered_at | timestamptz | read-only |
| last_failed_at | timestamptz | read-only |
| last_error | text | read-only: the last failure |
| failing_since | timestamptz | read-only: since when every delivery failed; null once one succeeds |
| created_at | timestamptz | default: now() |
| updated_at | timestamptz | default: now() |

At most 3 webhooks per organization (a fourth is refused, 400); one lists several tables.

**Signing** ([Standard Webhooks](https://www.standardwebhooks.com)): every delivery carries \`webhook-id\` (the envelope's \`id\`), \`webhook-timestamp\` (Unix seconds of this attempt) and \`webhook-signature\`: \`v1,\` and the base64 HMAC-SHA256 of \`<webhook-id>.<webhook-timestamp>.<raw body>\`, keyed with the base64-decoded part of the \`signing_secret\` in \`decrypted_vault\` after \`whsec_\`. Check it on the raw body, before parsing it, and refuse a timestamp more than 5 minutes off; a Standard Webhooks library does both: \`new Webhook(signing_secret).verify(rawBody, headers)\`. \`POST /rest/v1/rpc/rotate_webhook_secret\` \`{"webhook_id"}\` (owners) returns a new secret; for 24 hours both sign, space-separated in \`webhook-signature\`, so switch any time that day.

**Delivery:** each change to a listed table is POSTed to the url as \`{"id": "<uuid>", "entity": "<table>", "action": "insert" | "update", "data": <the row after the change>}\` (an account's \`data.extra\` carries its access_token, and refresh_token where it has one, read from its vault as it goes out; never a member's personal account's), with \`authorization: Bearer <token>\` when the webhook has a token (check it on arrival). Inserts and updates are sent (\`logs\`: inserts), deletes are not; an update of an account or a contact address that changes nothing (a sweep reading it again) is no update, and isn't sent. A message whose receipt or delete arrives before it is sent once its content does, as an \`insert\`. Any 2xx is success; anything else (a redirect too: none is followed), or no answer within 10 s, is tried again after 1, 2, 4, 8 and 16 minutes, then every 30, for 12 hours, or when a 429 or 503's \`Retry-After\` says. So a change can arrive more than once, always with the same \`id\`: drop one already seen. Changes to a row still waiting go out as one delivery of its latest state, an insert staying \`insert\`; \`data.updated_at\` tells two updates of one row apart. Order is not kept. A webhook gets up to 50 deliveries at a time, 10 at once. A 410, or 3 days of failures, pauses it and writes a log (category \`webhook\`). After a pause, or for what was given up, catch up by reading the rows created since the last one seen, \`GET /rest/v1/messages?organization_id=eq.<org>&created_at=gt.<its created_at>&order=created_at\`, and a message's current status by its id.

### webhook_deliveries
Read-only, owners: the changes waiting to go to a webhook, and those given up (kept 7 days).
| Column | Type | Notes |
|--------|------|-------|
| id | uuid | PK |
| webhook_id | uuid | FK → webhooks.id |
| organization_id | uuid | |
| entity | webhook_table | |
| row_key | jsonb | the row's primary key |
| action | webhook_operation | |
| data | jsonb | the row after its latest change |
| event_id | uuid | the delivery's \`id\` |
| armed_at | timestamptz | when the change came; it is given up 12 hours later |
| due_at | timestamptz | the next try |
| claimed_at | timestamptz | set while it is being sent |
| attempts | integer | failed tries |
| last_error | text | |
| given_up_at | timestamptz | |

### invitations
| Column | Type | Notes |
|--------|------|-------|
| id | uuid | PK, default: gen_random_uuid() |
| organization_id | uuid | FK → organizations.id |
| email | text | required; the invitation key |
| role | role | default: member |
| status | text | pending, accepted, rejected, revoked |
| invited_by | uuid | FK → agents.id |
| created_at | timestamptz | default: now() |
| updated_at | timestamptz | default: now() |

### api_keys
| Column | Type | Notes |
|--------|------|-------|
| id | uuid | PK, default: gen_random_uuid() |
| organization_id | uuid | FK → organizations.id |
| name | text | required |
| role | role | default: member |
| key_hash | text | the key's sha256, in hex: find a key's row with \`key_hash=eq.<sha256>\` |
| vault | jsonb | \`{"key": true}\`: the key is OpenBSP's, made at insert, and never changes (to replace one, create another and delete it) |
| decrypted_vault | jsonb | \`{"key": "sk_…"}\`, for owners; not in \`*\`, select it: \`select=*,decrypted_vault\` (a write's return takes it beside named columns: \`select=id,name,role,decrypted_vault\`) |
| created_at | timestamptz | default: now() |
| updated_at | timestamptz | default: now() |

---

## RPC Functions

| Path | Description |
|------|-------------|
| /rest/v1/rpc/accept_invitation | Accept an invitation (body: {"invitation_id": "<uuid>"}); returns the agent id |
| /rest/v1/rpc/reject_invitation | Reject an invitation (body: {"invitation_id": "<uuid>"}) |
| /rest/v1/rpc/text_limit | Longest text a service sends (body: {"service": "whatsapp", "type": "text"}); null = no limit |

---

## Edge Function Endpoints

### WhatsApp Management

Template routes take a JSON body \`{"organization_id": "<uuid>", "organization_address": "<phone number ID>", "template"?: {...}}\`. A disconnected account answers 409.

| Path | Method | Description |
|------|--------|-------------|
| /functions/v1/whatsapp-management/templates | PUT | List templates from Meta, refreshing \`whatsapp_templates\`; with \`template: {"id": "..."}\`, fetch that one. To read them, GET \`whatsapp_templates\` |
| /functions/v1/whatsapp-management/templates | POST | Create a template: \`{"name", "language", "category", "parameter_format": "NAMED", "components": [...]}\`, as Meta takes it. A picture, video or document header, a carousel card's too, needs a sample for Meta's review: \`{"type": "HEADER", "format": "IMAGE", "example": {"header_handle": ["<stored file's uri>"]}}\`, which is uploaded to Meta |
| /functions/v1/whatsapp-management/templates | PATCH | Edit a template. \`components\` replaces them all: one left out (a picture, the buttons) is deleted from it. A header's sample goes back as the link it was read with, or as another stored file's uri |
| /functions/v1/whatsapp-management/templates | DELETE | Delete a template |

### WhatsApp Web

| Path | Method | Description |
|------|--------|-------------|
| /functions/v1/whatsapp-web-management/sessions | POST | Link a number (signed in, not with an API key): \`{"organization_id": "<uuid>", "phone_number": "5491155551234", "history_days"?: 30}\` answers a \`session_id\` and, at once or shortly after, the \`pairing_code\` to type on the phone. \`history_days\` is how many days of its past messages to bring, 0 (none) to 180; 30 when omitted |
| /functions/v1/whatsapp-web-management/sessions/pending/<session_id> | GET | How the pairing goes: \`status\` (pending, paired, error) and \`pairing_code\` |

### Telegram

| Path | Method | Description |
|------|--------|-------------|
| /functions/v1/telegram-management/sessions | POST | Link an account (signed in, not with an API key): \`{"organization_id": "<uuid>", "phone_number"?: "5491155551234", "history_days"?: 30}\` answers a \`session_id\` and its \`status\`. With a number, Telegram sends it a code (\`needs_code\`, \`code\` says by which way); without one, \`qr_code\` is what to scan in Telegram's app. \`history_days\` is how many days of its past messages to bring, 0 (none) to 180; 30 when omitted |
| /functions/v1/telegram-management/sessions/pending/<session_id> | GET | How the pairing goes: \`status\` (pending, needs_code, needs_password, paired, error), \`qr_code\`, which changes, \`code\`, \`password_hint\`, and \`reason\` on an error |
| /functions/v1/telegram-management/sessions/pending/<session_id> | POST | Its next step: \`{"code": "<the code>"}\`, \`{"resend": true}\` for another one, or \`{"password": "<the account's two-step password>"}\` when it has one. A wrong one is a 422, \`cause.code\` being \`code_invalid\` or \`password_invalid\`; a resend too soon, a 429 with \`cause.retry_after\` in seconds |

Both of the paths under \`pending\` take \`?organization_id=<uuid>\`.

Connecting accounts runs through the MCP server's own tools (WhatsApp Business, Instagram and TikTok through an onboarding link, whose page asks how much history a WhatsApp number brings; WhatsApp Web through a pairing code) or in the OpenBSP app (Slack and Telegram too).

---

## Example Queries

**List the organization's accounts, every service:**
\`GET /rest/v1/organizations_addresses?select=service,address,status,issue,extra&order=service.asc\`

**Search contacts by name:**
\`GET /rest/v1/contacts?name=ilike.*john*&select=id,name,addresses,notes&order=name.asc\`

**List contact addresses (first 10):**
\`GET /rest/v1/contacts_addresses?select=address,extra,status&limit=10&order=address.asc\`

**Search contact addresses by name:** (name lives in extra — saved address-book name or push name)
\`GET /rest/v1/contacts_addresses?or=(extra->synced->>name.ilike.*john*,extra->>name.ilike.*john*)&select=address,extra\`

**Recent conversations:**
\`GET /rest/v1/conversations?select=id,service,address,name,type,updated_at&order=updated_at.desc&limit=10\`

**Recent Instagram conversations:**
\`GET /rest/v1/conversations?service=eq.instagram&select=id,address,name,updated_at&order=updated_at.desc&limit=10\`

**Messages in a conversation:**
\`GET /rest/v1/messages?conversation_id=eq.<uuid>&select=id,sender_address,content,timestamp&order=timestamp.asc\`

**Recent incoming messages:** (authored by a contact, i.e. sender_address set)
\`GET /rest/v1/messages?sender_address=not.is.null&select=id,service,conversation_id,sender_address,content,timestamp&order=timestamp.desc&limit=20\`

**Search messages by text:** (\`content.text\`, a caption's too)
\`GET /rest/v1/messages?content->>text=ilike.*invoice*&select=id,conversation_id,sender_address,content,timestamp&order=timestamp.desc&limit=20\`

**List AI agents:** (an agent with no user is an AI agent)
\`GET /rest/v1/agents?user_id=is.null&deleted_at=is.null&select=id,name,extra\`

**Send a message (via insert):** the conversation's service, organization_address and address say where it goes — any service.
\`POST /rest/v1/messages\` with body:
\`\`\`json
{
  "organization_id": "<uuid>",
  "service": "instagram",
  "organization_address": "<account address>",
  "conversation_address": "<conversation address>",
  "content": {"version": "1", "type": "text", "kind": "text", "text": "Hello!"}
}
\`\`\`
A WhatsApp conversation takes free-form text only within 24h of the contact's last message; past that, send a template. Its \`data\` is WhatsApp's template object: the name, the language and, when the template has variables, \`components\` holding their values in order (\`header\`, \`body\`; a button's by its \`index\`):
\`\`\`json
"content": {"version": "1", "type": "data", "kind": "template", "data": {
  "name": "order_ready",
  "language": {"code": "es_AR"},
  "components": [{"type": "body", "parameters": [{"type": "text", "text": "Ana"}, {"type": "text", "text": "#1234"}]}]
}}
\`\`\`
A template with named variables (\`{{first_name}}\`) takes each value with its name, in any order: \`{"type": "text", "parameter_name": "first_name", "text": "Ana"}\`.
One whose header is an image, a video or a document needs the file each time it is sent, a stored file's uri or a public link: \`{"type": "header", "parameters": [{"type": "image", "image": {"link": "internal://media/..."}}]}\` (\`video\` and \`document\` alike; a document is a PDF, and may add its \`filename\`).
One with a link button whose \`url\` ends in a variable needs what goes there, percent-encoded, \`index\` being the button's place from 0: \`{"type": "button", "sub_type": "url", "index": "0", "parameters": [{"type": "text", "text": "orders/1234"}]}\`.
One with a carousel needs all its cards, \`card_index\` being each one's place from 0, with what that card takes: its picture or video, a stored file's uri, and its texts' and links' values: \`{"type": "carousel", "cards": [{"card_index": 0, "components": [{"type": "header", "parameters": [{"type": "image", "image": {"link": "internal://media/..."}}]}]}, ...]}\`.
At insert the template is checked against the account's templates (it must exist, be approved, get all those values and, if it is marketing, go to a contact who has not stopped the account's marketing messages; a 400 says what is wrong) and filled in: the body goes into \`text\`, beside \`header\`, \`footer\`, \`buttons\` and a carousel's \`cards\`. \`GET /rest/v1/whatsapp_templates\` lists the account's templates and their variables.
**How sends go out:** within a second of their insert (a scheduled one, of its \`timestamp\`), each account's at most so many a second: whatsapp 80 (20 on a number shared with the WhatsApp Business app), instagram 10, other services 50; \`extra.max_per_second\` on the account sets its own. An answer to a contact who wrote in the last 10 minutes goes first, a template last. A send the service turns away for a while (a rate limit, an outage) is tried again for 12 hours, then stamped \`status.failed\` with the last error. Until it goes, a message reads \`status.pending\`. An account holds at most 100,000 messages waiting: an insert that would leave more is refused whole with a 429 (\`PT429\`, its hint saying how long the account takes to send them). A message counts only what waits ahead of it or beside it: a template counts everything, any other message all but the templates, so a campaign's templates never refuse a person's message; an answer to a contact who wrote in the last 10 minutes is never refused. A marketing message WhatsApp holds back to keep a contact's engagement healthy (error 131049) goes again a day later, once: it reads \`pending\` again, \`status.rescheduled\` saying when, with the error kept in \`status.errors\`.
**Schedule a message:** give it a later \`timestamp\`; it waits \`pending\` and goes out at that time (not on \`local\`, which only delivers at once). Until then, cancel it by deleting it: \`DELETE /rest/v1/messages?id=eq.<id>\` takes one the account wrote whose time is still ahead (a post is cancelled with its publication). To change one, cancel it and send it again.
Note: The \`reply\` tool is easier: it takes a conversation_id and fills in the rest.

**Publish a post (Instagram, TikTok):** a post is a publication — a conversation of type \`publication\` — whose first message is the post; the dispatcher publishes it at the message's \`timestamp\` (now by default; a later one schedules it, published within about a minute of it). Create the publication, then its post:
\`POST /rest/v1/conversations\` with body \`{"organization_id": "<uuid>", "service": "instagram", "organization_address": "<account address>", "address": "", "type": "publication"}\` and header \`Prefer: return=representation\` (its address becomes its own id), then
\`\`\`json
POST /rest/v1/messages
{
  "organization_id": "<uuid>",
  "conversation_id": "<publication id>",
  "timestamp": "2026-12-01T15:00:00Z",
  "content": {"version": "1", "type": "file", "kind": "post",
    "file": {"mime_type": "image/jpeg", "uri": "https://example.com/photo.jpg"},
    "text": "The caption", "data": {}}
}
\`\`\`
The kind is what it is published as: \`post\` (on Instagram a JPEG image, or a video, which Instagram makes a reel; on TikTok a video — MP4, MOV, WebM — or a JPEG or WebP photo), \`reel\` (Instagram, a video) or \`story\` (Instagram, either; it shows no caption). Several media — an Instagram carousel (images and videos) or a TikTok photo post (images) — make the post a bundle, its one caption at the root: \`{"version": "1", "type": "parts", "kind": "post", "text": "The caption", "data": {}, "parts": [{"type": "file", "kind": "image", "file": {...}, "text": "this image's alt text"}, ...]}\`. A post's media are described like any file's. \`data\` is its configuration, and its link once published (\`data.url\`).
Options go in \`content.data.options\`, named as the service's API names them (one it doesn't take is refused): Instagram — \`collaborators\` (up to 3 usernames; not on stories), \`user_tags\` (\`[{"username", "x", "y"}]\`, x/y from 0 to 1 on images), \`alt_text\` (images), \`share_to_feed\` (reels), \`is_ai_generated\`, a reel's cover \`thumb_offset\` (ms) or \`cover_url\`, and \`comment_enabled: false\` (comments off, set right after publishing); TikTok — \`disable_comment\`, \`disable_duet\` and \`disable_stitch\` (videos), \`is_brand_organic\` ("Promotional content"), \`is_branded_content\` ("Paid partnership"), \`is_ai_generated\`, a video's cover \`thumbnail_offset\` (ms) or \`custom_thumbnail_url\`, and a photo post's \`title\` and \`photo_cover_index\`. Editing the medium (a frame, a trim, the sound) is not an option: publish it already edited.
Cancel one not published yet by deleting its publication: \`DELETE /rest/v1/conversations?id=eq.<publication id>\` (a published one can't be deleted). To reschedule, cancel and create it again.
List them: \`GET /rest/v1/conversations?type=eq.publication&select=id,service,organization_address,external_id,messages(timestamp,content,status)&order=created_at.desc\`
The \`publish\` tool is easier: it takes the account, the medium and the caption.
`;
