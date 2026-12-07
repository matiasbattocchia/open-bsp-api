drop policy "owners can read their orgs api keys" on "public"."api_keys";

alter table "public"."api_keys" add column "key_hash" text;

alter table "public"."api_keys" add column "vault" jsonb;

alter table "public"."api_keys" add column "vault_id" uuid;

CREATE UNIQUE INDEX api_keys_key_hash_key ON public.api_keys USING btree (key_hash);

alter table "public"."api_keys" add constraint "api_keys_key_hash_key" UNIQUE using index "api_keys_key_hash_key";

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.api_key_hash(key text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO ''
AS $function$
  select encode(sha256(convert_to(key, 'UTF8')), 'hex');
$function$
;

CREATE OR REPLACE FUNCTION public.decrypted_vault(public.api_keys)
 RETURNS jsonb
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select s.decrypted_secret::jsonb
  from public.api_keys k
  join vault.decrypted_secrets s on s.id = k.vault_id
  where k.id = $1.id
    and public.may_read_vault(k.organization_id, 'owner');
$function$
;

CREATE OR REPLACE FUNCTION public.keep_api_key()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  _key text;
begin
  if tg_op = 'UPDATE' then
    new.key := old.key;
    new.key_hash := old.key_hash;
    new.vault := old.vault;
    return new;
  end if;

  _key := coalesce(
    new.key,
    case
      when current_user not in ('anon', 'authenticated')
        and jsonb_typeof(new.vault -> 'key') = 'string'
      then new.vault ->> 'key'
    end,
    'sk_' || encode(extensions.gen_random_bytes(16), 'hex')
  );

  new.vault := jsonb_build_object('key', _key);
  new.key := _key;
  new.key_hash := public.api_key_hash(_key);

  return new;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.may_read_vault(organization_id uuid, least_role public.role)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select (select auth.role()) = 'service_role'
    or (
      least_role is not null
      and organization_id in (select public.get_authorized_orgs(least_role))
    );
$function$
;

CREATE OR REPLACE FUNCTION public.decrypted_vault(public.organizations_addresses)
 RETURNS jsonb
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select s.decrypted_secret::jsonb
  from public.organizations_addresses a
  join vault.decrypted_secrets s on s.id = a.vault_id
  where a.organization_id = $1.organization_id
    and a.service = $1.service
    and a.address = $1.address
    and public.may_read_vault(
      a.organization_id,
      case when a.agent_id is null then 'owner'::public.role end
    );
$function$
;

CREATE OR REPLACE FUNCTION public.decrypted_vault(public.webhooks)
 RETURNS jsonb
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select s.decrypted_secret::jsonb
  from public.webhooks w
  join vault.decrypted_secrets s on s.id = w.vault_id
  where w.id = $1.id
    and public.may_read_vault(w.organization_id, 'owner');
$function$
;

CREATE OR REPLACE FUNCTION public.get_authorized_orgs(role public.role DEFAULT 'member'::public.role)
 RETURNS SETOF uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  req_level int;
  api_key text;
  org_id uuid;
begin
  req_level := case role::text
    when 'owner' then 3
    when 'admin' then 2
    else 1 -- 'member'
  end;

  -- First, try JWT authentication via auth.uid()
  if auth.uid() is not null then
    -- Aliased because the parameter is also called `role`: a bare `role` here
    -- would resolve to it, and every caller would come back an owner.
    --
    -- No invitation clause: an agents row is a member, full stop. It used to
    -- also have to exclude rows whose invitation was still pending, and every
    -- helper that forgot to was a hole. Invitations are their own table now.
    return query select a.organization_id from public.agents a
    where
      a.user_id = auth.uid()
    -- A deleted agent is a former member: this is what makes marking the row
    -- revoke access rather than merely rename it.
    and a.deleted_at is null
    and (
      case a.role
        when 'owner' then 3
        when 'admin' then 2
        else 1 -- 'member'
      end
    ) >= req_level;

    -- Authenticated but lacking the requested role: return the empty set so RLS
    -- subqueries can fall through to other OR-combined policies (e.g. a member
    -- editing themselves while an owner-only policy is also evaluated).
    -- Raising here would short-circuit the whole RLS evaluation.
    -- raise exception using
    --   errcode = '42501',
    --   message = format('insufficient permissions, %s role required', role::text);
    return;
  end if;

  -- Fallback to API key authentication
  api_key := current_setting('request.headers', true)::json->>'api-key';

  if api_key is not null then
    select a.organization_id into org_id
    from public.api_keys a
    where a.key_hash = public.api_key_hash(api_key)
    and (
      case (a.role::text)
        when 'owner' then 3
        when 'admin' then 2
        else 1 -- 'member'
      end
    ) >= req_level;

    if org_id is not null then
      return next org_id;
    end if;
    -- Same reasoning as the JWT branch: invalid key or insufficient role returns
    -- the empty set, not a raise. Validate api-key existence at the request edge
    -- (e.g. a pre-request hook) if you want loud failure for missing/invalid keys.
    -- raise exception using
    --   errcode = '42501',
    --   message = format('invalid api key or insufficient permissions, %s role required', role::text);
    return;
  end if;

  raise exception using
    errcode = '42501',
    message = 'authentication required',
    hint = 'use api-key header or jwt authentication';
end;
$function$
;


  create policy "owners can read their orgs api keys"
  on "public"."api_keys"
  as permissive
  for select
  to authenticated, anon
using (((key_hash = ( SELECT public.api_key_hash(((current_setting('request.headers'::text, true))::json ->> 'api-key'::text)) AS api_key_hash)) OR (organization_id IN ( SELECT public.get_authorized_orgs('owner'::public.role) AS get_authorized_orgs))));


CREATE TRIGGER delete_vault AFTER DELETE ON public.api_keys FOR EACH ROW WHEN ((old.vault_id IS NOT NULL)) EXECUTE FUNCTION public.store_vault();

CREATE TRIGGER keep_api_key BEFORE INSERT OR UPDATE ON public.api_keys FOR EACH ROW EXECUTE FUNCTION public.keep_api_key();

CREATE TRIGGER set_vault BEFORE INSERT OR UPDATE ON public.api_keys FOR EACH ROW EXECUTE FUNCTION public.store_vault();


