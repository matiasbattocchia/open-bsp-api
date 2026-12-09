drop trigger if exists "delete_vault" on "public"."organizations";

drop policy "admins can update their orgs" on "public"."organizations";


  create table "public"."storage_deletions" (
    "name" text not null,
    "created_at" timestamp with time zone not null default now()
      );


alter table "public"."storage_deletions" enable row level security;

alter table "public"."organizations" add column "deleted_at" timestamp with time zone;

CREATE INDEX ledger_agent_id_idx ON billing.ledger USING btree (agent_id) WHERE (agent_id IS NOT NULL);

CREATE INDEX ledger_message_id_idx ON billing.ledger USING btree (message_id) WHERE (message_id IS NOT NULL);

CREATE INDEX logs_organization_id_created_at_idx ON public.logs USING btree (organization_id, created_at);

-- Builds in one scan of messages, blocking its writes meanwhile (about 6 s on
-- prod, as messages_templates_idx did): deploy it at a quiet hour.
CREATE INDEX messages_agent_id_idx ON public.messages USING btree (agent_id) WHERE (agent_id IS NOT NULL);

CREATE UNIQUE INDEX storage_deletions_pkey ON public.storage_deletions USING btree (name);

alter table "public"."storage_deletions" add constraint "storage_deletions_pkey" PRIMARY KEY using index "storage_deletions_pkey";

alter table "public"."organizations" add constraint "organizations_retention_days_check" CHECK (
CASE jsonb_typeof((extra -> 'retention_days'::text))
    WHEN 'number'::text THEN (((((extra ->> 'retention_days'::text))::numeric >= (1)::numeric) AND (((extra ->> 'retention_days'::text))::numeric <= (3650)::numeric)) AND ((((extra ->> 'retention_days'::text))::numeric % (1)::numeric) = (0)::numeric))
    ELSE ((extra -> 'retention_days'::text) IS NULL)
END) not valid;

alter table "public"."organizations" validate constraint "organizations_retention_days_check";

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.before_delete_on_organizations()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  update public.organizations
  set deleted_at = now()
  where id = old.id and deleted_at is null;

  update public.organizations_addresses
  set status = 'disconnected'
  where organization_id = old.id
    and service <> 'local'
    and status = 'connected';

  return null;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.before_insert_on_organizations()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
begin
  if new.extra -> 'retention_days' = 'null'::jsonb then
    new.extra := new.extra - 'retention_days';
  elsif new.extra is null or not new.extra ? 'retention_days' then
    new.extra := coalesce(new.extra, '{}'::jsonb)
      || '{"retention_days": 90}'::jsonb;
  end if;

  return new;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.keep_deleted_disconnected()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if exists (
    select 1 from public.organizations
    where id = new.organization_id and deleted_at is not null
  ) then
    new.status := 'disconnected';
  end if;

  return new;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.organization_retention_unchanged(p_id uuid, p_extra jsonb)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
begin
  return exists (
    select 1 from public.organizations
    where id = p_id
      and extra -> 'retention_days'
        is not distinct from p_extra -> 'retention_days'
  );
end;
$function$
;

CREATE OR REPLACE FUNCTION public.reap_data(budget integer DEFAULT 2000)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  _org record;
  _cutoff timestamptz;
  _left integer := budget;
  _n integer;
  _conversations uuid[];
begin
  for _org in
    select o.id, o.deleted_at, o.extra
    from public.organizations o
    where (o.deleted_at is null and o.extra ? 'retention_days')
      or (
        o.deleted_at is not null
        and (
          exists (
            select 1 from public.organizations_addresses a
            where a.organization_id = o.id
          )
          or exists (
            select 1 from public.agents a
            where a.organization_id = o.id
          )
        )
      )
    order by o.deleted_at nulls last, o.id
  loop
    exit when _left <= 0;

    _cutoff := case
      when _org.deleted_at is not null then 'infinity'::timestamptz
      -- Through numeric: 90.0 passes the check as 90.
      else now() - make_interval(
        days => (_org.extra ->> 'retention_days')::numeric::integer
      )
    end;

    with batch as (
      select m.id
      from public.messages m
      where m.organization_id = _org.id
        and m.created_at < _cutoff
      order by m.created_at
      limit _left
    ), gone as (
      delete from public.messages m
      using batch b
      where m.id = b.id
      returning m.conversation_id, m.content
    ), files as (
      insert into public.storage_deletions (name)
      select distinct substr(f.uri, length('internal://media/') + 1)
      from gone g
      cross join lateral (
        select g.content -> 'file' ->> 'uri'
        union all
        select p -> 'file' ->> 'uri'
        from jsonb_array_elements(
          case
            when jsonb_typeof(g.content -> 'parts') = 'array'
            then g.content -> 'parts'
            else '[]'::jsonb
          end
        ) p
      ) f(uri)
      where _org.deleted_at is null
        and f.uri like 'internal://media/%'
      on conflict do nothing
    )
    select count(*), array_agg(distinct g.conversation_id)
    into _n, _conversations
    from gone g;

    _left := _left - _n;

    -- The conversations those messages left empty. Deleting one with messages
    -- would take them along, unbatched.
    delete from public.conversations c
    where c.id = any (_conversations)
      and c.created_at < _cutoff
      and not exists (
        select 1 from public.messages m
        where m.conversation_id = c.id
      );

    get diagnostics _n = row_count;
    _left := _left - _n;

    with batch as (
      select l.id
      from public.logs l
      where l.organization_id = _org.id
        and l.created_at < _cutoff
      limit greatest(_left, 0)
    )
    delete from public.logs l
    using batch b
    where l.id = b.id;

    get diagnostics _n = row_count;
    _left := _left - _n;

    continue when _org.deleted_at is null or _left <= 0;

    -- A deleted organization: once its messages are gone, the conversations
    -- that never had one, then its address book, and last the rest.
    if not exists (
      select 1 from public.messages m where m.organization_id = _org.id
    ) then
      with batch as (
        select c.id
        from public.conversations c
        where c.organization_id = _org.id
          and not exists (
            select 1 from public.messages m
            where m.conversation_id = c.id
          )
        limit _left
      )
      delete from public.conversations c
      using batch b
      where c.id = b.id;

      get diagnostics _n = row_count;
      _left := _left - _n;
    end if;

    delete from public.contacts_addresses c
    where c.ctid = any (array(
      select a.ctid
      from public.contacts_addresses a
      where a.organization_id = _org.id
      limit greatest(_left, 0)
    ));

    get diagnostics _n = row_count;
    _left := _left - _n;

    continue when exists (
      select 1 from public.messages m where m.organization_id = _org.id
    ) or exists (
      select 1 from public.conversations c where c.organization_id = _org.id
    ) or exists (
      select 1 from public.logs l where l.organization_id = _org.id
    ) or exists (
      select 1 from public.contacts_addresses a where a.organization_id = _org.id
    );

    delete from public.webhooks where organization_id = _org.id;
    delete from public.api_keys where organization_id = _org.id;
    delete from public.campaigns where organization_id = _org.id;
    delete from public.whatsapp_templates where organization_id = _org.id;
    delete from public.onboarding_tokens where organization_id = _org.id;
    delete from public.invitations where organization_id = _org.id;
    delete from public.contacts where organization_id = _org.id;
    -- Before the agents: a change names the agent who asked for it.
    delete from billing.subscription_changes where organization_id = _org.id;
    -- Before the agents: an account names its AI agent, a restrict.
    delete from public.organizations_addresses where organization_id = _org.id;
    delete from public.agents where organization_id = _org.id;
    -- After the accounts: deleting one counts it off the usage.
    delete from billing.usage where organization_id = _org.id;
    delete from billing.alerts where organization_id = _org.id;

    update public.organizations
    set vault = null
    where id = _org.id and vault is not null;
  end loop;

  return budget - greatest(_left, 0);
end;
$function$
;

CREATE OR REPLACE FUNCTION public.take_storage_deletions(n integer)
 RETURNS SETOF text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  return query
  with queued as (
    select
      d.name,
      'internal://media/' || d.name as uri,
      case
        when split_part(d.name, '/', 2) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        then split_part(d.name, '/', 2)::uuid
      end as org
    from public.storage_deletions d
    order by d.created_at, d.name
    limit n
  ), pictures as (
    select p.uri
    from public.organizations_addresses a
    cross join lateral (
      values (a.extra ->> 'picture'), (a.extra -> 'profile' ->> 'picture')
    ) p(uri)
    where a.organization_id in (select q.org from queued q)
      and p.uri is not null
    union
    select p.uri
    from public.contacts_addresses c
    cross join lateral (
      values (c.extra ->> 'picture'), (c.extra -> 'profile' ->> 'picture')
    ) p(uri)
    where c.organization_id in (select q.org from queued q)
      and p.uri is not null
  ), referenced as (
    select q.name
    from queued q
    where q.uri in (select p.uri from pictures p)
      or exists (
        select 1 from public.messages m
        where m.content -> 'file' ->> 'uri' = q.uri
      )
      or exists (
        select 1 from public.messages m
        where m.content ->> 'type' = 'parts'
          and m.content -> 'parts' @> jsonb_build_array(jsonb_build_object(
            'file', jsonb_build_object('uri', q.uri)
          ))
      )
  ), forgotten as (
    delete from public.storage_deletions d
    using referenced r
    where d.name = r.name
  )
  select q.name
  from queued q
  where q.name not in (select r.name from referenced r);
end;
$function$
;

CREATE OR REPLACE FUNCTION billing.update_storage_usage()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  _org_id uuid;
  _size_gb numeric;
begin
  if tg_op = 'INSERT' then
    _org_id := (string_to_array(new.name, '/'))[2]::uuid;
    _size_gb := coalesce((new.metadata->>'size')::numeric, 0) / 1000000000.0;
    perform billing.update_usage(_org_id, 'storage', _size_gb);
    return new;
  elsif tg_op = 'DELETE' then
    _org_id := (string_to_array(old.name, '/'))[2]::uuid;
    -- A deleted organization's file, storage-gc draining its folder: its usage
    -- rows went with it (reap_data), so there is nothing to credit back.
    if not exists (
      select 1 from public.organizations
      where id = _org_id and deleted_at is null
    ) then
      return old;
    end if;
    _size_gb := coalesce((old.metadata->>'size')::numeric, 0) / 1000000000.0;
    perform billing.update_usage(_org_id, 'storage', -_size_gb);
    return old;
  end if;

  return coalesce(new, old);
end;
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
    -- A deleted organization is nobody's (before_delete_on_organizations).
    join public.organizations o
      on o.id = a.organization_id and o.deleted_at is null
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
    join public.organizations o
      on o.id = a.organization_id and o.deleted_at is null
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

CREATE OR REPLACE FUNCTION public.mark_agent_deleted()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if not exists (
    select 1 from public.organizations
    where id = old.organization_id
      and deleted_at is null
    for update skip locked
  ) then
    return old;
  end if;

  update public.agents
  set deleted_at = coalesce(deleted_at, now())
  where id = old.id;

  return null;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.prevent_last_owner_deletion()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  owner_count int;
begin
  -- Skip the check for an organization being deleted: marked deleted, its
  -- members going with the rest (reap_data), or its row going (a cascade,
  -- which holds the row locked).
  if not exists (
    select 1 from public.organizations
    where id = old.organization_id
      and deleted_at is null
    for update skip locked
  ) then
    return old;
  end if;

  if old.role = 'owner' then
    -- An agents row IS a member (invitations are their own table), and an
    -- owner is a person: `user_id is not null`.
    select count(*) into owner_count
    from public.agents
    where organization_id = old.organization_id
      and role = 'owner'
      and user_id is not null
      and deleted_at is null
      and id <> old.id;

    if owner_count = 0 then
      raise exception 'Cannot delete the last owner of an organization';
    end if;
  end if;

  return old;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.prevent_owner_user_deletion()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  owned int;
begin
  select count(*) into owned
  from public.agents a
  join public.organizations o
    on o.id = a.organization_id and o.deleted_at is null
  where a.user_id = old.id
    and a.role = 'owner'
    and a.deleted_at is null;

  if owned > 0 then
    raise exception 'Cannot delete a user who still owns % organization(s)', owned
      using hint = 'transfer ownership, leave, or delete the organization first';
  end if;

  return old;
end;
$function$
;

grant delete on table "public"."storage_deletions" to "anon";

grant insert on table "public"."storage_deletions" to "anon";

grant references on table "public"."storage_deletions" to "anon";

grant select on table "public"."storage_deletions" to "anon";

grant trigger on table "public"."storage_deletions" to "anon";

grant truncate on table "public"."storage_deletions" to "anon";

grant update on table "public"."storage_deletions" to "anon";

grant delete on table "public"."storage_deletions" to "authenticated";

grant insert on table "public"."storage_deletions" to "authenticated";

grant references on table "public"."storage_deletions" to "authenticated";

grant select on table "public"."storage_deletions" to "authenticated";

grant trigger on table "public"."storage_deletions" to "authenticated";

grant truncate on table "public"."storage_deletions" to "authenticated";

grant update on table "public"."storage_deletions" to "authenticated";

grant delete on table "public"."storage_deletions" to "service_role";

grant insert on table "public"."storage_deletions" to "service_role";

grant references on table "public"."storage_deletions" to "service_role";

grant select on table "public"."storage_deletions" to "service_role";

grant trigger on table "public"."storage_deletions" to "service_role";

grant truncate on table "public"."storage_deletions" to "service_role";

grant update on table "public"."storage_deletions" to "service_role";


  create policy "admins can update their orgs"
  on "public"."organizations"
  as permissive
  for update
  to authenticated, anon
using ((id IN ( SELECT public.get_authorized_orgs('admin'::public.role) AS get_authorized_orgs)))
with check (((id IN ( SELECT public.get_authorized_orgs('admin'::public.role) AS get_authorized_orgs)) AND (deleted_at IS NULL) AND (public.organization_retention_unchanged(id, extra) OR (id IN ( SELECT public.get_authorized_orgs('owner'::public.role) AS get_authorized_orgs)))));


CREATE TRIGGER mark_deleted BEFORE DELETE ON public.organizations FOR EACH ROW EXECUTE FUNCTION public.before_delete_on_organizations();

CREATE TRIGGER set_retention BEFORE INSERT ON public.organizations FOR EACH ROW EXECUTE FUNCTION public.before_insert_on_organizations();

CREATE TRIGGER a_keep_deleted_disconnected BEFORE INSERT OR UPDATE OF status ON public.organizations_addresses FOR EACH ROW WHEN ((new.status = 'connected'::text)) EXECUTE FUNCTION public.keep_deleted_disconnected();

-- Hand-written: a function is born executable by every API role, and these
-- are the reaper's own (see 04-11_reaper.sql).
revoke execute on function public.reap_data(integer) from public, anon, authenticated;

revoke execute on function public.take_storage_deletions(integer) from public, anon, authenticated;
