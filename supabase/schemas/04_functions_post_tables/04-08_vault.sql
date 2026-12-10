-- The values a row's `vault` holds (see store_vault), selected like a column:
-- `select=*,decrypted_vault`. Not part of `*`, so nobody gets them without
-- asking. null for whoever may not see them.
--
-- Volatile, so an insert or update that selects it back sees what it just
-- wrote; stable would read the vault as it was before the statement. The row
-- is read again by its key: the function trusts no other field of the row it
-- is given.

-- Whether the caller reads the vault of an organization's row whose values
-- are read from the role given up: the functions (service role) always, and
-- nobody else when the role is null. Each table's decrypted_vault names its
-- role.
create function private.may_read_vault(
  organization_id uuid,
  least_role public.role
) returns boolean
language sql
stable
set search_path = ''
as $$
  select (select auth.role()) = 'service_role'
    or (
      least_role is not null
      and organization_id in (select private.get_authorized_orgs(least_role))
    );
$$;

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
    and private.may_read_vault(
      a.organization_id,
      case when a.agent_id is null then 'owner'::public.role end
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
    and private.may_read_vault(w.organization_id, 'owner');
$$;

-- An API key's key: the functions' and its organization's owners', who alone
-- manage API keys.
create function public.decrypted_vault(public.api_keys) returns jsonb
language sql
volatile
security definer
set search_path = ''
as $$
  select s.decrypted_secret::jsonb
  from public.api_keys k
  join vault.decrypted_secrets s on s.id = k.vault_id
  where k.id = $1.id
    and private.may_read_vault(k.organization_id, 'owner');
$$;

-- An AI agent's secrets: the functions' and its organization's admins' and
-- owners', who configure agents.
create function public.decrypted_vault(public.agents) returns jsonb
language sql
volatile
security definer
set search_path = ''
as $$
  select s.decrypted_secret::jsonb
  from public.agents a
  join vault.decrypted_secrets s on s.id = a.vault_id
  where a.id = $1.id
    and private.may_read_vault(a.organization_id, 'admin');
$$;

-- An organization's secrets: the functions' and its admins' and owners', who
-- configure it.
create function public.decrypted_vault(public.organizations) returns jsonb
language sql
volatile
security definer
set search_path = ''
as $$
  select s.decrypted_secret::jsonb
  from public.organizations o
  join vault.decrypted_secrets s on s.id = o.vault_id
  where o.id = $1.id
    and private.may_read_vault(o.id, 'admin');
$$;
