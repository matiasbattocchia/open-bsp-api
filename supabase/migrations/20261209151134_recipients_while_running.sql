set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.recipient_removed()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  update public.messages m
  set status = jsonb_build_object(
    'pending', null,
    'failed', now(),
    'errors', jsonb_build_array('Removed from the campaign')
  )
  where m.id = old.message_id
    and m.status->>'pending' is not null
    and m.status->>'failed' is null;

  return null;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.guard_recipient()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  _campaign public.campaigns;
  _template public.whatsapp_templates;
  _problem text[];
begin
  if current_user not in ('authenticated', 'anon') then
    if tg_op = 'INSERT' then
      new.address := public.recipient_address(new.address);
    end if;

    return coalesce(new, old);
  end if;

  -- An addition waits for a minute of the campaign underway (run_campaign
  -- holds the row) and reads what it left: it never lands, pending, in a
  -- campaign that just turned done. A change or a removal holds its
  -- recipient's row instead, which run_campaign waits for.
  if tg_op = 'INSERT' then
    select c.* into _campaign
    from public.campaigns c
    where c.id = new.campaign_id
    for share;
  else
    select c.* into _campaign
    from public.campaigns c
    where c.id = old.campaign_id;
  end if;

  if not found then
    raise exception using
      errcode = 'foreign_key_violation',
      message = format('Campaign %s does not exist', coalesce(new.campaign_id, old.campaign_id));
  end if;

  if _campaign.status not in ('draft', 'running', 'paused') then
    raise exception using
      errcode = 'check_violation',
      message = format(
        'The campaign is %s: its recipients are written while it is a draft, running or paused',
        _campaign.status
      ),
      hint = 'Make a new campaign for them.';
  end if;

  if tg_op = 'DELETE' then
    if old.status not in ('pending', 'held') then
      raise exception using
        errcode = 'check_violation',
        message = format(
          '%s is %s: a recipient can be removed only until its message goes out',
          old.address,
          old.status
        );
    end if;

    return old;
  end if;

  if tg_op = 'UPDATE' and old.status <> 'pending' then
    raise exception using
      errcode = 'check_violation',
      message = format(
        '%s is %s: a recipient can be changed only until its message is made',
        old.address,
        old.status
      );
  end if;

  if tg_op = 'UPDATE' and new.campaign_id <> old.campaign_id then
    raise exception using
      errcode = 'check_violation',
      message = 'A recipient stays in its campaign';
  end if;

  new.organization_id := _campaign.organization_id;
  new.address := public.recipient_address(new.address);

  if new.address = '' then
    raise exception using
      errcode = 'check_violation',
      message = 'A recipient needs an address';
  end if;

  if tg_op = 'INSERT' then
    new.status := 'pending';
    new.reason := null;
    new.message_id := null;
  else
    new.status := old.status;
    new.reason := old.reason;
    new.message_id := old.message_id;
  end if;

  _template := public.whatsapp_template_of(
    _campaign.organization_id,
    _campaign.organization_address,
    _campaign.content #>> '{data,name}',
    _campaign.content #>> '{data,language,code}'
  );

  -- A row is null only with every field null, and not null only with none.
  if _template.id is not null then
    _problem := public.whatsapp_template_problem(
      _template,
      public.campaign_message_content(_campaign, new.components)
    );

    if _problem is not null then
      raise exception using
        errcode = 'check_violation',
        message = format('%s: %s', new.address, _problem[1]),
        hint = coalesce(_problem[2], 'Its components: [{"type": "body", "parameters": [...]}]');
    end if;
  end if;

  return new;
end;
$function$
;

CREATE TRIGGER recipient_removed AFTER DELETE ON public.recipients FOR EACH ROW WHEN (((old.status = 'held'::text) AND (old.message_id IS NOT NULL))) EXECUTE FUNCTION public.recipient_removed();



-- The trigger's: a function is born executable by every API role.
revoke execute on function public.recipient_removed() from public, anon, authenticated;
