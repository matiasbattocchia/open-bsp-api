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
-- The files of a live organization's deleted messages go to
-- storage_deletions, for storage-gc. Deleting fires no webhook: those are for
-- inserts and updates.
create function public.reap_data(budget integer default 2000) returns integer
language plpgsql
security definer
set search_path to ''
as $$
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
$$;

-- The queued files (storage_deletions) nothing references any more, at most
-- `n`, oldest first, for storage-gc to remove from the media bucket and then
-- forget. A queued file referenced again, by a message holding the same file
-- or by an account's or a contact's picture, is forgotten here and stays.
create function public.take_storage_deletions(n integer) returns setof text
language plpgsql
security definer
set search_path to ''
as $$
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
$$;

-- The cron runs reap_data, and storage-gc takes the queue with the service
-- role. A function is born executable by every API role.
revoke execute on function public.reap_data(integer) from public, anon, authenticated;
revoke execute on function public.take_storage_deletions(integer) from public, anon, authenticated;
