-- An organization's subscription to the changes of some of its tables, which
-- the webhook-deliverer POSTs to `url` (see webhook_deliveries).
create table public.webhooks (
  id uuid default gen_random_uuid() not null,
  organization_id uuid not null,
  -- The tables whose changes it gets; each delivery's `entity` names one.
  tables public.webhook_table[] not null,
  -- Deprecated: the table of a webhook that has one, null when it has
  -- several, for clients written before `tables`. Writing it sets `tables`.
  table_name public.webhook_table,
  -- For every table it lists; logs only has inserts.
  operations public.webhook_operation[] not null,
  url character varying not null,
  -- Its secrets, kept in Supabase Vault (see store_vault) and read from
  -- decrypted_vault:
  -- - `token`, the owner's, sent as is: `authorization: Bearer <token>`;
  -- - `signing_secret`, which signs every delivery (Standard Webhooks:
  --   webhook-id, webhook-timestamp, webhook-signature), so the endpoint can
  --   tell it is OpenBSP's and unchanged. OpenBSP's to make: generated at
  --   insert, replaced by rotate_webhook_secret;
  -- - `previous_signing_secret`, the one before the last rotation, which
  --   still signs beside the new one for 24 hours, so the endpoint can switch
  --   without missing deliveries.
  vault jsonb,
  vault_id uuid,
  -- Copies of the vault's, for clients that read them here. Writing `token`
  -- sets the vault's (mirror_webhook_token).
  token character varying,
  signing_secret text default (
    'whsec_' || encode(extensions.gen_random_bytes(32), 'base64')
  ) not null,
  previous_signing_secret text,
  signing_secret_rotated_at timestamp with time zone,
  -- Set by an owner to stop the deliveries, or by the deliverer when the
  -- endpoint says it is gone (410) or has failed every delivery for 3 days.
  -- Clearing it resumes them; what was given up meanwhile is not sent again.
  paused_at timestamp with time zone,
  -- The endpoint's health, written by the deliverer alone.
  last_delivered_at timestamp with time zone,
  last_failed_at timestamp with time zone,
  last_error text,
  -- Since when every delivery has failed; null once one succeeds.
  failing_since timestamp with time zone,
  created_at timestamp with time zone default now() not null,
  updated_at timestamp with time zone default now() not null
);

alter table only public.webhooks
add constraint webhooks_pkey
primary key (id);

alter table only public.webhooks
add constraint webhooks_organization_id_fkey
foreign key (organization_id)
references public.organizations(id)
on delete cascade;

alter table only public.webhooks
add constraint webhooks_tables_check
check (cardinality(tables) > 0);

alter table only public.webhooks
add constraint webhooks_operations_check
check (cardinality(operations) > 0);

-- A delivery carries the org's data, and signing does not hide it: https,
-- or http to this machine for local development.
alter table only public.webhooks
add constraint webhooks_url_https
check (
  url ~* '^https://'
  or url ~* '^http://(localhost|127\.0\.0\.1|\[::1\]|[^/:?#]+\.localhost|host\.docker\.internal)(:[0-9]+)?([/?#]|$)'
);

create index webhooks_organization_idx
on public.webhooks
using btree (organization_id);

create trigger limit_webhooks
before insert
on public.webhooks
for each row
execute function public.limit_webhooks();

create trigger set_updated_at
before update
on public.webhooks
for each row
execute function public.moddatetime('updated_at');

create trigger set_webhook_tables
before insert or update
on public.webhooks
for each row
execute function public.set_webhook_tables();

create trigger keep_webhook_health
before insert or update
on public.webhooks
for each row
execute function public.keep_webhook_health();

create trigger keep_webhook_signing_secret
before insert or update
on public.webhooks
for each row
execute function public.keep_webhook_signing_secret();

create trigger set_token
before insert or update
on public.webhooks
for each row
execute function public.mirror_webhook_token();

-- After keep_webhook_signing_secret and set_token, which fire before it by
-- name.
create trigger set_vault
before insert or update
on public.webhooks
for each row
execute function public.store_vault();

create trigger delete_vault
after delete
on public.webhooks
for each row
when (old.vault_id is not null)
execute function public.store_vault();
