-- The values a row's `vault` holds (see store_vault), selected like a column:
-- `select=*,decrypted_vault`. Not part of `*`, so nobody gets them without
-- asking. null for whoever may not see them.
--
-- Volatile, so an insert or update that selects it back sees what it just
-- wrote; stable would read the vault as it was before the statement. The row
-- is read again by its key: the function trusts no other field of the row it
-- is given.

-- An account's credentials: the functions' (service role) and its
-- organization's owners', except a member's personal account's (agent_id
-- set, e.g. their Slack identity), whose credentials are the member's: the
-- README promises their DMs stay private from owners.
create function public.decrypted_vault(public.organizations_addresses) returns jsonb
language sql
volatile
security definer
set search_path = ''
as $$
  select s.decrypted_secret::jsonb
  from public.organizations_addresses a
  join vault.decrypted_secrets s on s.id = a.vault_id
  where a.organization_id = $1.organization_id
    and a.service = $1.service
    and a.address = $1.address
    and (
      (select auth.role()) = 'service_role'
      or (
        a.agent_id is null
        and a.organization_id in (select public.get_authorized_orgs('owner'))
      )
    );
$$;

-- A webhook's secrets: the functions' and its organization's owners', who
-- alone read webhooks.
create function public.decrypted_vault(public.webhooks) returns jsonb
language sql
volatile
security definer
set search_path = ''
as $$
  select s.decrypted_secret::jsonb
  from public.webhooks w
  join vault.decrypted_secrets s on s.id = w.vault_id
  where w.id = $1.id
    and (
      (select auth.role()) = 'service_role'
      or w.organization_id in (select public.get_authorized_orgs('owner'))
    );
$$;
