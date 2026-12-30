-- Every minute (cron retry-agent-calls): repeats the calls to agent-client that
-- never reached it. The agent answers late, or not at all when someone else
-- did meanwhile (settledBy). After the tenth the call is given up, and the
-- organization's logs say so.
create function public.retry_agent_calls() returns void
language plpgsql
security definer
set search_path = ''
as $$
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
$$;

-- OpenBSP's own: the triggers and the cron run them. A function is born
-- executable by every API role.
revoke execute on function public.call_agent(jsonb) from public, anon, authenticated;
revoke execute on function public.retry_agent_calls() from public, anon, authenticated;
