drop policy "members can read their orgs addresses" on "public"."organizations_addresses";

alter table "public"."organizations_addresses" add column "deleted_at" timestamp with time zone;

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.account_has_data(organization_id uuid, service public.service, address text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select exists (
    select 1 from public.conversations c
    where c.organization_id = account_has_data.organization_id
      and c.organization_address = account_has_data.address
      and c.service = account_has_data.service
  ) or exists (
    select 1 from public.contacts_addresses a
    where a.organization_id = account_has_data.organization_id
      and a.organization_address = account_has_data.address
      and a.service = account_has_data.service
  ) or exists (
    select 1 from public.logs l
    where l.organization_id = account_has_data.organization_id
      and l.organization_address = account_has_data.address
      and l.service = account_has_data.service
  ) or exists (
    select 1 from public.metrics m
    where m.organization_id = account_has_data.organization_id
      and m.organization_address = account_has_data.address
      and m.service = account_has_data.service
  ) or exists (
    select 1 from public.campaigns m
    where m.organization_id = account_has_data.organization_id
      and m.organization_address = account_has_data.address
      and m.service = account_has_data.service
  ) or exists (
    select 1 from public.conversations_agents v
    where v.organization_id = account_has_data.organization_id
      and v.organization_address = account_has_data.address
      and v.service = account_has_data.service
  );
$function$
;

CREATE OR REPLACE FUNCTION public.before_delete_on_organizations_addresses()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if exists (
    select 1 from public.organizations
    where id = old.organization_id and deleted_at is not null
  ) then
    return old;
  end if;

  update public.organizations_addresses
  set deleted_at = now(),
    status = 'disconnected',
    vault = null
  where organization_id = old.organization_id
    and service = old.service
    and address = old.address
    and deleted_at is null;

  return null;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.revive_deleted_account()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if public.account_has_data(old.organization_id, old.service, old.address) then
    raise exception 'This account is still being deleted'
      using
        errcode = '23505',
        hint = 'Connect it again once its history is gone, usually within minutes.';
  end if;

  new.deleted_at := null;
  -- Dropped by set_extra, which merges after this.
  new.extra := coalesce(new.extra, '{}'::jsonb)
    || '{"deletion_code": null}'::jsonb;

  return new;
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

  return budget - greatest(_left, 0);
end;
$function$
;


  create policy "admins can delete their orgs disconnected addresses"
  on "public"."organizations_addresses"
  as permissive
  for delete
  to authenticated, anon
using (((organization_id IN ( SELECT public.get_authorized_orgs('admin'::public.role) AS get_authorized_orgs)) AND (status <> 'connected'::text) AND (service <> 'local'::public.service)));



  create policy "members can read their orgs addresses"
  on "public"."organizations_addresses"
  as permissive
  for select
  to authenticated, anon
using (((organization_id IN ( SELECT public.get_authorized_orgs('member'::public.role) AS get_authorized_orgs)) AND (deleted_at IS NULL)));


CREATE TRIGGER a_revive_deleted BEFORE UPDATE ON public.organizations_addresses FOR EACH ROW WHEN (((old.deleted_at IS NOT NULL) AND (new.status = 'connected'::text))) EXECUTE FUNCTION public.revive_deleted_account();

CREATE TRIGGER mark_deleted BEFORE DELETE ON public.organizations_addresses FOR EACH ROW EXECUTE FUNCTION public.before_delete_on_organizations_addresses();



-- Hand-written: db diff carries no function privileges. reap_data, the
-- triggers and the Instagram status URL (service role) ask account_has_data; a
-- function is born executable by every API role.
revoke execute on function public.account_has_data(uuid, public.service, text) from public, anon, authenticated;
