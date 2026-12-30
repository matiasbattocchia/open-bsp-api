
  create table "public"."agent_calls" (
    "message_id" uuid not null,
    "request_id" bigint not null,
    "called_at" timestamp with time zone not null default now(),
    "attempts" integer not null default 1
      );


alter table "public"."agent_calls" enable row level security;

CREATE UNIQUE INDEX agent_calls_pkey ON public.agent_calls USING btree (message_id);

alter table "public"."agent_calls" add constraint "agent_calls_pkey" PRIMARY KEY using index "agent_calls_pkey";

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.call_agent(message jsonb)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  _message_id uuid := message ->> 'id';
  _attempt integer := 1 + coalesce(
    (select c.attempts from public.agent_calls c where c.message_id = _message_id),
    0
  );
  _base_url text;
  _auth_token text;
  _request_id bigint;
begin
  select decrypted_secret into _base_url
  from vault.decrypted_secrets where name = 'edge_functions_url';
  select decrypted_secret into _auth_token
  from vault.decrypted_secrets where name = 'edge_functions_token';

  select http_post into _request_id from net.http_post(
    _base_url || '/agent-client',
    jsonb_build_object(
      'type', 'INSERT',
      'table', 'messages',
      'schema', 'public',
      'record', message,
      'old_record', null,
      'attempt', _attempt
    ),
    '{}'::jsonb,
    jsonb_build_object(
      'content-type', 'application/json',
      'authorization', 'Bearer ' || _auth_token
    ),
    10000
  );

  insert into public.agent_calls (message_id, request_id, attempts)
  values (_message_id, _request_id, _attempt)
  on conflict (message_id) do update
  set
    request_id = excluded.request_id,
    called_at = excluded.called_at,
    attempts = excluded.attempts;

  return _request_id;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.retry_agent_calls()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  _call public.agent_calls;
  _message public.messages;
begin
  for _call in
    select *
    from public.agent_calls c
    where c.called_at <= now() - interval '30 seconds'
      -- not one pg_net hasn't sent yet
      and not exists (
        select from net.http_request_queue q where q.id = c.request_id
      )
    order by c.called_at
    limit 100
    for update skip locked
  loop
    select * into _message
    from public.messages m
    where m.id = _call.message_id;

    -- The message was deleted; or the call did arrive, at an agent-client that
    -- doesn't take its calls (an earlier version).
    if not found or exists (
      select
      from net._http_response r
      where r.id = _call.request_id
        and r.status_code between 200 and 299
    ) then
      delete from public.agent_calls c where c.message_id = _call.message_id;
      continue;
    end if;

    if _call.attempts < 10 then
      perform public.call_agent(to_jsonb(_message));
      continue;
    end if;

    delete from public.agent_calls c where c.message_id = _call.message_id;

    -- Every incoming message is handed over: only one an agent could have
    -- answered was missed.
    if exists (
      select
      from public.agents a
      where a.organization_id = _message.organization_id
        and a.user_id is null
        and a.deleted_at is null
    ) then
      insert into public.logs (
        organization_id, organization_address, service, level, category,
        message, metadata
      )
      values (
        _message.organization_id,
        _message.organization_address,
        _message.service,
        'error',
        'agent',
        'The AI agent could not be reached: a message was left unanswered',
        jsonb_build_object(
          'message_id', _message.id,
          'conversation_id', _message.conversation_id
        )
      );
    end if;
  end loop;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.edge_function()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  request_id bigint;
  payload jsonb;
  base_url text;
  auth_token text;
  path text := tg_argv[0]::text;
  method text := tg_argv[1]::text;
  headers jsonb default '{}'::jsonb;
  params jsonb default '{}'::jsonb;
  timeout_ms integer := 10000;
begin
  if path is null or path = 'null' then
    raise exception 'path argument is missing';
  end if;

  if method is null or method = 'null' then
    raise exception 'method argument is missing';
  end if;

  if path = '/agent-client' then
    insert into supabase_functions.hooks
      (hook_table_id, hook_name, request_id)
    values
      (tg_relid, tg_name, public.call_agent(to_jsonb(new)));

    return new;
  end if;

  if tg_argv[2] is null or tg_argv[2] = 'null' then
    select decrypted_secret into auth_token from vault.decrypted_secrets where name = 'edge_functions_token';

    headers = jsonb_build_object(
      'content-type', 'application/json',
      'authorization', 'Bearer ' || auth_token
    );
  else
    headers = tg_argv[2]::jsonb;
  end if;

  if tg_argv[3] is null or tg_argv[3] = 'null' then
    params = '{}'::jsonb;
  else
    params = tg_argv[3]::jsonb;
  end if;

  select decrypted_secret into base_url from vault.decrypted_secrets where name = 'edge_functions_url';

  case
    when method = 'get' then
      select http_get into request_id from net.http_get(
        base_url || path,
        params,
        headers,
        timeout_ms
      );
    when method = 'post' then
      payload = jsonb_build_object(
        'old_record', old,
        'record', new,
        'type', tg_op,
        'table', tg_table_name,
        'schema', tg_table_schema
      );

      select http_post into request_id from net.http_post(
        base_url || path,
        payload,
        params,
        headers,
        timeout_ms
      );
    else
      raise exception 'method argument % is invalid', method;
  end case;

  insert into supabase_functions.hooks
    (hook_table_id, hook_name, request_id)
  values
    (tg_relid, tg_name, request_id);

  return new;
end
$function$
;

CREATE OR REPLACE FUNCTION public.local_message_to_agent()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  segments text[] := string_to_array(new.conversation_address, ':');
begin
  -- Two-member rosters only, for now: deleting this guard is the entire
  -- multi-party extension. Group/channel addresses are a single uuid and fail
  -- it too, and `is distinct from` keeps a peerless row (null address) out.
  if array_length(segments, 1) is distinct from 2 then
    return new;
  end if;

  if not exists (
    select 1 from public.agents a
    where a.organization_id = new.organization_id
      and a.id::text = any (segments)
      and a.id <> new.agent_id
      and a.user_id is null
      and a.deleted_at is null
  ) then
    return new;
  end if;

  insert into supabase_functions.hooks
    (hook_table_id, hook_name, request_id)
  values
    (tg_relid, tg_name, public.call_agent(to_jsonb(new)));

  return new;
end
$function$
;

grant select, delete on table public.agent_calls to service_role;

revoke execute on function public.call_agent(jsonb) from public, anon, authenticated;
revoke execute on function public.retry_agent_calls() from public, anon, authenticated;

