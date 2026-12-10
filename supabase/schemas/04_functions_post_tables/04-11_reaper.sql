-- Deletes what has outlived its organization's retention, and what is left of
-- a deleted organization, a batch at a time: pg_cron runs it every minute
-- (reap-data), and each run deletes at most `budget` rows of the large tables
-- (messages, conversations, logs, contacts_addresses) in all, so a large
-- organization goes over many runs instead of in one statement no timeout
-- allows. Returns how many of those it deleted.
--
-- Retention (organizations.extra.retention_days) counts from when a row
-- was stored, created_at, so a history import keeps its messages a full
-- retention from the import: the messages older than that, the conversations
-- they leave empty, and the account logs.
--
-- A deleted organization (deleted_at) keeps nothing: its messages, the
-- conversations they leave empty, its logs and address book, then, once those
-- are gone, the small tables, in the order their foreign keys allow, and its
-- vault. The organization row stays with its billing records: invoices,
-- payments, the ledger, the subscription. storage-gc drains its folder.
--
-- A deleted account (organizations_addresses.deleted_at) of a live
-- organization keeps nothing either: its messages, its conversations, address
-- book and logs, then its campaigns, metrics and visibility rows. Its row
-- stays (mark_deleted).
--
-- The files of a live organization's deleted messages are storage-gc's too,
-- once nothing holds them (unreferenced_media). Deleting fires no webhook:
-- those are for inserts and updates.
create function public.reap_data(budget integer default 2000) returns integer
language plpgsql
security definer
set search_path to ''
as $$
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
$$;

-- Whether a deleted account still holds anything reap_data removes: its
-- history is gone once it does not. Each test runs on an index that starts with
-- the account.
create function public.account_has_data(
  organization_id uuid,
  service public.service,
  address text
) returns boolean
language sql
stable
security definer
set search_path to ''
as $$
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
$$;

-- The files of live organizations that nothing holds, at most `n`, oldest
-- first, for storage-gc to remove from the media bucket: attachments,
-- artifacts and pictures stored more than a day ago that no message holds,
-- anywhere in its content (media_files), and that are no account's or
-- contact's picture. The day is for a file uploaded before the message that
-- sends it. These files are named by their content, so one goes only when its
-- last holder does. A deleted organization's folder goes whole (storage-gc),
-- and the organization's own files (files/<name>) stay until deleted.
--
-- Each file costs a lookup in messages, about a millisecond: each hour of the
-- day checks its own 24th of the files, by a hash of the name, so a request
-- stays within the API's statement timeout and every file is checked daily.
create function public.unreferenced_media(n integer) returns setof text
language sql
stable
security definer
set search_path to ''
as $$
  with pictures as (
    select unnest(public.media_files(a.extra)) as name
    from public.organizations_addresses a
    union
    select unnest(public.media_files(c.extra))
    from public.contacts_addresses c
    where c.extra::text like '%internal://media/%'
  )
  select o.name
  from storage.objects o
  join public.organizations g
    on g.id::text = split_part(o.name, '/', 2)
    and g.deleted_at is null
  where o.bucket_id = 'media'
    and o.name like 'organizations/%'
    and split_part(o.name, '/', 3) in ('attachments', 'artifacts', 'pictures')
    and o.created_at < now() - interval '1 day'
    and (hashtext(o.name) & 2147483647) % 24 = extract(hour from now())::integer
    and o.name not in (select p.name from pictures p)
    and not exists (
      select 1 from public.messages m
      where public.media_files(m.content) @> array[o.name]
    )
  order by o.created_at, o.name
  limit n;
$$;

-- The cron runs reap_data, and storage-gc asks for unreferenced_media with the
-- service role. A function is born executable by every API role.
revoke execute on function public.reap_data(integer) from public, anon, authenticated;
revoke execute on function public.unreferenced_media(integer) from public, anon, authenticated;
revoke execute on function public.account_has_data(uuid, public.service, text) from public, anon, authenticated;
