# TODO

## Billing (long-term)

Core billing

- [ ] Monthly re-grant of balance products — usage caps reset each calendar
      month (billing.remaining), but credits are granted only when the
      subscription starts (initialize_subscription)
- [ ] WhatsApp template billing — record template send costs in the ledger
      (costs table is ready, just needs the ledger insert in the dispatcher)
- [x] Plan downgrade scheduling — store pending plan change, apply at period end
      instead of immediately

Monetization

- [x] Invoice generation — aggregate usage + overages from plans_products,
      create invoice + items
- [x] Payment integration — Dodo Payments checkout for paid plans, webhooks for
      payment success/failure/refunds

## Slack integration (internal comms)

- [ ] Thread panel UI in open-bsp-ui — a Slack thread reply names its root in
      `content.re_message_id`, but the UI shows it in the channel timeline;
      Slack without threads is broken

- [ ] UI: don't render unechoed Slack sends — a dispatched row has
      sender_address null until the echo fills in the member's Slack user id, so
      other members would briefly see it attributed as their own; hide (or mark
      pending) rows with sender null + status.accepted in Slack conversations
      until the echo lands

- [ ] UI: Realtime visibility updates — subscribe the UI to
      `conversations_agents` changes so a newly-visible conversation appears
      without refresh (needs the table in the realtime publication and possibly
      `webhook_table`)

- [x] Review webhooks — allow more than one table per webhook

- [ ] Review re-syncs — e.g. re-sync since the last message; does a media
      message re-sync overwrite the internal file uri (internal://media/…),
      causing loss/re-upload/content re-extraction?

- [ ] Offer user-scoped WhatsApp/Instagram connections

## General

- [x] Webhook delivery retries — a queue (webhook_deliveries) with attempts,
      backoff and paused webhooks

- [x] Batched organization deletion — a delete marks the organization
      (deleted_at) and hides it at once; reap_data (pg_cron, every minute)
      removes its data a batch at a time and storage-gc its files. The row stays
      with its invoices, payments, ledger and subscription.

- [x] Batched account deletion — a delete marks the account (deleted_at),
      disconnected, hidden and without credentials; reap_data removes its
      history a batch at a time, and the row stays. Admins delete disconnected
      accounts; Instagram's data deletion callback marks the account and its
      status URL says whether the history is gone. Reconnecting waits (409)
      until it is.

- [ ] To be considered: delete an account left disconnected, on every service —
      after 30 days, with its history, as an admin's delete does; the email
      about a lost account and the app say the date, and connecting it again
      cancels it. Not on the event itself: of 53 organizations that lost a
      WhatsApp account, 21 connected one again, 19 of them within 17 days. Not
      the accounts Meta banned or flagged, which it may reinstate. Those already
      disconnected get the full 30 days from the launch. Instagram's data
      deletion requests stay immediate.

- [x] Message retention (issue #17) — `extra.retention_days`, 1–365, new
      organizations start at 90, admins set it; only the system keeps one for
      ever (none). Older messages go, with the conversations they leave empty,
      old logs, and their files once nothing else holds them.

- [x] Inactive organizations — `delete_inactive_organizations(90)`: no connected
      account, no member sign-in or session and no paid plan for 90 days, run
      daily by a cron job (self-hosters unschedule it to opt out).

- [x] Deleting an organization waits for its accounts to be disconnected (409) —
      each through its service: a WhatsApp Web device logged out, a WhatsApp
      number deregistered or, for coexistence, its WABA unsubscribed.

- [x] UI: the retention setting in the organization settings

- [ ] UI: the delete dialog saying the data goes in the background

- [x] Contact erasure (issue #17, point 6) — an admin deletes the contact's
      contacts_addresses row: it is marked (deleted_at) and emptied, and
      reap_data removes their chat, their messages in groups and channels and
      their comments stored until then (erased_at). The marked row is the record
      of the request.

- [ ] User account deletion — someone whose organizations are all deleted keeps
      their auth.users row (email, sign-ins); nothing deletes it

- [x] Move the RLS helpers out of `public` — they are in `private`, which
      PostgREST does not serve; `/rpc/get_authorized_orgs` stays, a public
      function that calls the helper as the caller.

- [ ] Members' lists still show deleted agents — the SELECT policies keep them
      readable on purpose (message authorship, roster names), so the filtering
      belongs to the readers: UI member lists, and anything that ever counts
      seats.

- [ ] API-key-created `local` groups and channels are invisible orphans — a
      direct conversation takes its participants from its address, but a group
      or channel starts with its creator, `auth.uid()`, which an API key lacks:
      the row lands with no participants and no one can ever see it. Either drop
      `anon` from the policy for those types or give the keyless path a
      `channel`.

- [ ] Uniform connection ownership — whatsapp/instagram already resolve the
      newest connected row, so reconnecting from another org steals the
      connection (fine: whoever owns the account may move it). Do the same for
      slack (drop the connect 409) and the connectors. Exception: whatsapp-web
      is a device login, so several tenants can hold live sessions for one
      number at once. Optional: tenant discrimination in generic-webhook.

- [x] Data export — every table is readable as JSON through the REST API and
      every file through storage; a one-file dump would be a convenience

- [x] Encrypt API keys — stored as their sha256 only (key_hash)

- [x] Improved error handling
      https://modelcontextprotocol.io/specification/2025-03-26/server/tools#error-handling

- [x] Timestamp precision (JS milliseconds vs PostgreSQL microseconds)

- [x] API keys equal agents (same roles and policies)

- [x] Split supabase.ts into different files

- [x] Revisit contacts and contacts_addresses

- [ ] Respond to all / non-contacts

- [ ] Enhanced privacy (optional, do not store messages from contacts)

- [x] Revisit whatsapp-management security

- [x] Sanitize tool names Error: 400 Invalid 'tools[0].function.name': string
      does not match pattern. Expected a string that matches the pattern
      '^[a-zA-Z0-9_-]+$'.
