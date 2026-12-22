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
-- An erased contact (contacts_addresses.deleted_at) of a live account loses
-- the messages stored up to the request: their chat, what they wrote in the
-- account's groups and channels, and their comments, with the conversations
-- left empty. Then the erasure is done (erased_at).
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
-- first, for storage-gc to remove from the media bucket. A message holds the
-- files its content names (messages_media), an account or a contact its
-- picture: attachments and artifacts are held by messages alone, pictures by
-- the profiles that show them or by a message. A file goes once nothing holds
-- it, a day after it was stored, the day being for a file uploaded before the
-- message that sends it. These files are named by their content, so one goes
-- only when its last holder does. A deleted organization's folder goes whole
-- (storage-gc), and the organization's own files (files/<name>) stay until
-- deleted.
--
-- Without nested loops: the planner takes the bucket's files for a few
-- hundred (it has no statistics on their paths) and would look each one up in
-- messages_media, tens of thousands of random reads that pass the API's
-- statement timeout when those pages are not cached. A hash join reads
-- messages_media once instead.
--
-- That read takes seconds when the pages come from disk, past the 8 s every
-- REST call gets: this function has a minute (PostgREST applies a function's
-- statement_timeout to its call).
create function public.unreferenced_media(n integer) returns setof text
language sql
stable
security definer
set search_path to ''
set enable_nestloop to off
set statement_timeout to '60s'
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
    and not exists (
      select 1 from public.messages_media h
      where h.name = o.name
    )
    and (
      split_part(o.name, '/', 3) <> 'pictures'
      or o.name not in (select p.name from pictures p)
    )
  order by o.created_at, o.name
  limit n;
$$;

-- Deletes the organizations nobody uses any more and returns how many: older
-- than `days`, none of whose accounts has been connected for `days` (counted
-- from the last change to an account, its disconnection among them), that no
-- member has signed in to or kept a session open in for `days`, and on a free
-- plan. What they still owe is written off: their unpaid invoices are voided,
-- as one refuses the delete (before_delete_on_organizations). The delete marks
-- each one (mark_deleted) and reap_data does the rest. A cron job runs it
-- daily with 90 days (delete-inactive-organizations).
create function public.delete_inactive_organizations(days integer default 90)
returns integer
language plpgsql
security definer
set search_path to ''
as $$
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

  update billing.invoices
  set status = 'void'
  where organization_id = any (_ids)
    and status = 'issued';

  delete from public.organizations where id = any (_ids);

  return coalesce(cardinality(_ids), 0);
end;
$$;

-- The cron runs reap_data, and storage-gc asks for unreferenced_media with the
-- service role. A function is born executable by every API role.
revoke execute on function public.reap_data(integer) from public, anon, authenticated;
revoke execute on function public.unreferenced_media(integer) from public, anon, authenticated;
revoke execute on function public.account_has_data(uuid, public.service, text) from public, anon, authenticated;
revoke execute on function public.delete_inactive_organizations(integer) from public, anon, authenticated;
