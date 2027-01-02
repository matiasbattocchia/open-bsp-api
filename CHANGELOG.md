# Changelog

## v1

- `messages.direction` and `contact_address` (conversations, messages) are
  dropped; superseded by `conversations.address`,
  `messages.conversation_address` and `sender_address` (incoming =
  `sender_address` set, outgoing = null).
- `group_address` was absorbed by the peer address (`conversations.address`,
  `messages.conversation_address`); use `conversations.type` to distinguish
  between direct, group, channel.
- `conversations.status` is dropped.
- `messages.thread_id` is dropped: a thread reply names its root in
  `content.re_message_id`, and a send with one goes into that thread.
- Accounts are keyed `(organization_id, service, address)`: add `service` to
  lookups.
- `conversations` is read-only outside `local` service.
- Deleting an agent sets `deleted_at` instead of removing the row.
- Invitations moved to `public.invitations`, keyed by email; answer them with
  the `accept_invitation` / `reject_invitation` RPCs. Inserting an agent with a
  `user_id` is refused; people join by accepting.
- `contacts_addresses` is keyed
  `(organization_id, organization_address, service, address)`: the same peer
  through two connections is two rows.
- `contacts` is dropped, along with `contacts_addresses.contact_id`: the
  address-book entry is the `contacts_addresses` row itself, its display name in
  `extra` (`synced.name`, else `name`). `contacts` webhooks are gone.
- A WhatsApp template message is refused at insert (400) when the account has no
  such approved template, a value it takes is missing (a variable's, its
  header's file, a link's end, a carousel's card), or it is marketing and the
  contact stopped the account's marketing messages; its `text` is the rendered
  body, beside `header`, `footer`, `buttons` and `cards`.
- The connector webhook reads a chat's lines about itself from `rooms`
  (`{address, name?, view?}`); `groups` is no longer read.
- `webhooks.table_name` is deprecated and will be removed: a webhook lists its
  tables in `tables`, and `table_name` is null on one with several.
- An organization has at most 3 webhooks; a fourth is refused (400).
- A webhook delivery the endpoint fails is retried for 12 hours, so it can
  arrive more than once: drop an `id` already seen. A row's changes still
  waiting arrive as one delivery of its latest state.
- A webhook's url must be https (http only to localhost).
- `webhooks.token` is deprecated and will be removed on 2027-01-06: write the
  token in `vault` (`{"token": "..."}`), read it from `decrypted_vault`.
- `organizations_addresses.extra` no longer holds `access_token` or
  `refresh_token` (a write with one is refused): owners read them from
  `decrypted_vault`, and an account webhook's delivery still carries them in
  `data.extra`.
- `api_keys.key` is dropped: owners read the key from `decrypted_vault`, and
  `key_hash` (its sha256, in hex) finds a key's row.
- `contacts_addresses` is read-only (an insert is refused, an update or delete
  changes nothing): the services file contacts, and a message reaches a new one.
- `agents.extra` no longer holds the provider key (`api_key`) or a tool's
  `config.headers`, `password` and `token`, nor
  `organizations.extra.media_preprocessing` its `api_key` (a write with one is
  refused): write them in `vault` (a tool's under its label), and admins and
  owners read them from `decrypted_vault`.
- An agent's tools have labels of their own: a write with two alike (case,
  accents and symbols aside) is refused (409). Alike labels were renumbered
  (`<label> 2`).
- `extra` has a size cap, as JSON text: `agents` 128 KB, `organizations` 64 KB,
  `conversations` and `conversations_agents` 16 KB. A larger write is refused.
- `organizations.extra.retention_days` is at most 365, and an update can't
  remove it (403).
- Deleting an organization with a connected account is refused (409): disconnect
  its accounts first.
- An admin's delete of a `contacts_addresses` row erases the contact: it is gone
  from the API, like a deleted account, and their messages stored until then go.
- `rpc/get_authorized_orgs` is gone: `GET /rest/v1/organizations` lists the
  caller's organizations.
- A daily job deletes the organizations with no connected account, no member
  signing in and no paid plan for 90 days
  (`cron.unschedule('delete-inactive-organizations')` keeps them).
- The remote MCP server refuses `Allowed-Contacts` and `Allowed-Accounts` (400):
  an API key reaches its whole organization.
- The remote MCP server's WhatsApp tools keyed by phone number are gone:
  `list_accounts` → `status`; `list_conversations`, `fetch_conversation` →
  `inbox`; `search_contacts`, `list_templates`, `fetch_template` → `query`;
  `send_message` → `reply`, or `change` for a template.
- The MCP servers' `query` and `change`, and `openbsp api`, work in the current
  organization unless the call gives another's `organization_id`: someone in
  several no longer reads them all at once.
- A WhatsApp number brings its last 30 days of messages when it connects, unless
  the signup or the pairing gives other `history_days` (0 to 180).
- The Instagram login asks every account for publishing and insights too: before
  updating, list in the `INSTAGRAM_TEST_SCOPES` secret the permissions Meta
  hasn't approved for your app.
