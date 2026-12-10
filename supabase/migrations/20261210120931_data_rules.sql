drop trigger if exists "set_retention" on "public"."organizations";

alter table "public"."organizations" drop constraint "organizations_retention_days_check";

drop function if exists "public"."before_insert_on_organizations"();

alter table "public"."contacts_addresses" add column "deleted_at" timestamp with time zone;

alter table "public"."contacts_addresses" add column "erased_at" timestamp with time zone;

CREATE INDEX contacts_addresses_deleted_at_idx ON public.contacts_addresses USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);

alter table "public"."organizations" add constraint "organizations_retention_days_check" CHECK (
CASE jsonb_typeof((extra -> 'retention_days'::text))
    WHEN 'number'::text THEN ((((extra ->> 'retention_days'::text))::numeric >= (1)::numeric) AND (((extra ->> 'retention_days'::text))::numeric <= (365)::numeric) AND ((((extra ->> 'retention_days'::text))::numeric % (1)::numeric) = (0)::numeric))
    ELSE ((extra -> 'retention_days'::text) IS NULL)
END) not valid;

alter table "public"."organizations" validate constraint "organizations_retention_days_check";

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.before_delete_on_contacts_addresses()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if coalesce((select auth.role()), '') not in ('anon', 'authenticated') then
    return old;
  end if;

  update public.contacts_addresses
  set deleted_at = now(),
    extra = null
  where organization_id = old.organization_id
    and organization_address = old.organization_address
    and service = old.service
    and address = old.address;

  return null;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.delete_inactive_organizations(days integer DEFAULT 90)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  _since timestamptz := now() - make_interval(days => days);
  _ids uuid[];
begin
  select array_agg(o.id) into _ids
  from public.organizations o
  where o.deleted_at is null
    and o.created_at < _since
    and not exists (
      select 1 from public.organizations_addresses a
      where a.organization_id = o.id
        and a.service <> 'local'
        and (a.status = 'connected' or a.updated_at >= _since)
    )
    and not exists (
      select 1
      from public.agents g
      join auth.users u on u.id = g.user_id
      where g.organization_id = o.id
        and (
          u.last_sign_in_at >= _since
          or exists (
            select 1 from auth.sessions s
            where s.user_id = u.id
              and coalesce(s.refreshed_at, s.updated_at, s.created_at) >= _since
          )
        )
    )
    and not exists (
      select 1
      from billing.subscriptions s
      join billing.plans p on p.id = s.plan_id
      where s.organization_id = o.id
        and p.price > 0
    );

  delete from public.organizations where id = any (_ids);

  return coalesce(cardinality(_ids), 0);
end;
$function$
;

CREATE OR REPLACE FUNCTION public.set_retention()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  -- The API's roles; the service role, migrations and definer functions are
  -- the system.
  _system boolean := current_user not in ('anon', 'authenticated');
  _given boolean :=
    coalesce(jsonb_typeof(new.extra -> 'retention_days') = 'number', false);
begin
  if tg_op = 'INSERT' then
    if new.extra -> 'retention_days' = 'null'::jsonb and _system then
      new.extra := new.extra - 'retention_days';
    elsif new.extra -> 'retention_days' = 'null'::jsonb then
      raise exception 'Only the system keeps messages for ever'
        using
          errcode = 'insufficient_privilege',
          hint = 'Give retention_days, from 1 to 365, or leave it out for 90.';
    elsif not coalesce(new.extra ? 'retention_days', false) then
      new.extra := coalesce(new.extra, '{}'::jsonb)
        || '{"retention_days": 90}'::jsonb;
    end if;
  elsif not _given
    and coalesce(jsonb_typeof(old.extra -> 'retention_days') = 'number', false)
    and not _system
  then
    raise exception 'Only the system keeps messages for ever'
      using
        errcode = 'insufficient_privilege',
        hint = 'Change retention_days, from 1 to 365, instead of removing it.';
  end if;

  return new;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.before_delete_on_organizations()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if exists (
    select 1 from public.organizations_addresses a
    where a.organization_id = old.id
      and a.service <> 'local'
      and a.status = 'connected'
      and a.deleted_at is null
  ) then
    raise exception 'This organization still has connected accounts'
      using
        errcode = 'foreign_key_violation',
        hint = 'Disconnect its accounts first.';
  end if;

  update public.organizations
  set deleted_at = now()
  where id = old.id and deleted_at is null;

  return null;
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
  _account record;
  _contact record;
  _cutoff timestamptz;
  _limit integer;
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
      returning m.conversation_id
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

  for _account in
    select a.organization_id, a.service, a.address
    from public.organizations_addresses a
    join public.organizations o
      on o.id = a.organization_id and o.deleted_at is null
    where a.deleted_at is not null
      and public.account_has_data(a.organization_id, a.service, a.address)
    order by a.deleted_at
  loop
    exit when _left <= 0;

    with batch as (
      select m.id
      from public.conversations c
      join public.messages m on m.conversation_id = c.id
      where c.organization_id = _account.organization_id
        and c.organization_address = _account.address
        and c.service = _account.service
      limit _left
    )
    delete from public.messages m
    using batch b
    where m.id = b.id;

    get diagnostics _n = row_count;
    _left := _left - _n;

    -- The conversations whose messages are gone. Deleting one with messages
    -- would take them along, unbatched.
    with batch as (
      select c.id
      from public.conversations c
      where c.organization_id = _account.organization_id
        and c.organization_address = _account.address
        and c.service = _account.service
        and not exists (
          select 1 from public.messages m where m.conversation_id = c.id
        )
      limit greatest(_left, 0)
    )
    delete from public.conversations c
    using batch b
    where c.id = b.id;

    get diagnostics _n = row_count;
    _left := _left - _n;

    delete from public.contacts_addresses c
    where c.ctid = any (array(
      select a.ctid
      from public.contacts_addresses a
      where a.organization_id = _account.organization_id
        and a.organization_address = _account.address
        and a.service = _account.service
      limit greatest(_left, 0)
    ));

    get diagnostics _n = row_count;
    _left := _left - _n;

    with batch as (
      select l.id
      from public.logs l
      where l.organization_id = _account.organization_id
        and l.organization_address = _account.address
        and l.service = _account.service
      limit greatest(_left, 0)
    )
    delete from public.logs l
    using batch b
    where l.id = b.id;

    get diagnostics _n = row_count;
    _left := _left - _n;

    continue when exists (
      select 1 from public.conversations c
      where c.organization_id = _account.organization_id
        and c.organization_address = _account.address
        and c.service = _account.service
    ) or exists (
      select 1 from public.contacts_addresses a
      where a.organization_id = _account.organization_id
        and a.organization_address = _account.address
        and a.service = _account.service
    ) or exists (
      select 1 from public.logs l
      where l.organization_id = _account.organization_id
        and l.organization_address = _account.address
        and l.service = _account.service
    );

    delete from public.campaigns
    where organization_id = _account.organization_id
      and organization_address = _account.address
      and service = _account.service;
    delete from public.metrics
    where organization_id = _account.organization_id
      and organization_address = _account.address
      and service = _account.service;
    delete from public.conversations_agents
    where organization_id = _account.organization_id
      and organization_address = _account.address
      and service = _account.service;
  end loop;

  for _contact in
    select c.organization_id, c.organization_address, c.service, c.address,
      c.deleted_at
    from public.contacts_addresses c
    join public.organizations o
      on o.id = c.organization_id and o.deleted_at is null
    join public.organizations_addresses a
      on a.organization_id = c.organization_id
      and a.service = c.service
      and a.address = c.organization_address
      and a.deleted_at is null
    where c.deleted_at is not null
      and (c.erased_at is null or c.erased_at < c.deleted_at)
    order by c.deleted_at
  loop
    exit when _left <= 0;

    _limit := _left;

    with batch as (
      (
        select m.id
        from public.conversations v
        join public.messages m on m.conversation_id = v.id
        where v.organization_id = _contact.organization_id
          and v.organization_address = _contact.organization_address
          and v.service = _contact.service
          and v.address = _contact.address
          and m.created_at <= _contact.deleted_at
      )
      union
      (
        select m.id
        from public.conversations v
        join public.messages m on m.conversation_id = v.id
        where v.organization_id = _contact.organization_id
          and v.organization_address = _contact.organization_address
          and v.service = _contact.service
          and v.type in ('group', 'channel')
          and m.sender_address = _contact.address
          and m.created_at <= _contact.deleted_at
      )
      union
      (
        select m.id
        from public.messages m
        where m.organization_id = _contact.organization_id
          and m.sender_address = _contact.address
          and m.content ->> 'kind' = 'comment'
          and m.organization_address = _contact.organization_address
          and m.service = _contact.service
          and m.created_at <= _contact.deleted_at
      )
      limit _limit
    ), gone as (
      delete from public.messages m
      using batch b
      where m.id = b.id
      returning m.conversation_id
    )
    select count(*), array_agg(distinct g.conversation_id)
    into _n, _conversations
    from gone g;

    _left := _left - _n;

    -- Short of the limit, the batch took them all.
    if _n < _limit then
      update public.contacts_addresses
      set erased_at = _contact.deleted_at
      where organization_id = _contact.organization_id
        and organization_address = _contact.organization_address
        and service = _contact.service
        and address = _contact.address
        and deleted_at = _contact.deleted_at;
    end if;

    delete from public.conversations v
    where v.id = any (_conversations)
      and not exists (
        select 1 from public.messages m
        where m.conversation_id = v.id
      );

    get diagnostics _n = row_count;
    _left := _left - _n;
  end loop;

  return budget - greatest(_left, 0);
end;
$function$
;


  create policy "admins can erase visible contacts addresses"
  on "public"."contacts_addresses"
  as permissive
  for delete
  to authenticated, anon
using (((organization_id IN ( SELECT private.get_authorized_orgs('admin'::public.role) AS get_authorized_orgs)) AND ((organization_id, service, organization_address) IN ( SELECT v.organization_id,
    v.service,
    v.address
   FROM private.get_visible_addresses() v(organization_id, service, address)))));


CREATE TRIGGER mark_deleted BEFORE DELETE ON public.contacts_addresses FOR EACH ROW EXECUTE FUNCTION public.before_delete_on_contacts_addresses();

CREATE TRIGGER set_retention BEFORE INSERT OR UPDATE ON public.organizations FOR EACH ROW EXECUTE FUNCTION public.set_retention();



-- The daily job (hosted) runs it as the database owner; nobody calls it
-- through the API.
revoke execute on function public.delete_inactive_organizations(integer) from public, anon, authenticated;
