drop trigger if exists "capture_webhook_updates" on "public"."messages";

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.capture_webhook_deliveries()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  -- The messages that had no content before this update.
  _empty text[] := '{}';
begin
  if tg_table_name = 'messages' and tg_op = 'UPDATE' then
    select coalesce(array_agg(o.id::text), '{}') into _empty
    from old_rows o
    where o.content = '{}'::jsonb;
  end if;

  insert into public.webhook_deliveries as d (
    webhook_id, organization_id, entity, row_key, action, data
  )
  select
    w.id,
    w.organization_id,
    tg_table_name::public.webhook_table,
    case tg_table_name
      when 'organizations_addresses' then jsonb_build_object(
        'service', r.data->'service',
        'address', r.data->'address'
      )
      when 'contacts_addresses' then jsonb_build_object(
        'organization_address', r.data->'organization_address',
        'service', r.data->'service',
        'address', r.data->'address'
      )
      else jsonb_build_object('id', r.data->'id')
    end,
    a.action,
    r.data
  from changed_rows n
  join public.webhooks w
    on w.organization_id = n.organization_id
    and w.tables @> array[tg_table_name::public.webhook_table]
    and w.paused_at is null
  -- A row's vault_id is the database's own; deliveries add an account's
  -- credentials when they go out (webhook-deliverer).
  cross join lateral (select to_jsonb(n) - 'vault_id' as data) r
  cross join lateral (
    select case
      when r.data->>'id' = any (_empty) then 'insert'
      else lower(tg_op)
    end::public.webhook_operation as action
  ) a
  where a.action = any (w.operations)
    and not (tg_table_name = 'messages' and r.data->'content' = '{}'::jsonb)
  on conflict (webhook_id, entity, row_key) where given_up_at is null
  do update set
    data = excluded.data,
    -- A row changed again before its insert went out is still new to the
    -- endpoint.
    action = case when d.action = 'insert' then d.action else excluded.action end,
    event_id = gen_random_uuid();

  return null;
end;
$function$
;

CREATE TRIGGER capture_webhook_updates AFTER UPDATE ON public.messages REFERENCING OLD TABLE AS old_rows NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION public.capture_webhook_deliveries();


