-- A WhatsApp template message as the contact will see it. Before it is sent,
-- the template is looked up in the account's copy (public.whatsapp_templates)
-- and checked: it must exist, be approved, get as many values as it has
-- variables and, if it is marketing, go to a contact who has not stopped
-- marketing messages. Its body goes into the content's text, beside its header (a text,
-- or {"type": "image"} and the like for media), footer and buttons, for
-- whoever shows or reads the message later: templates change, and a reply
-- makes sense next to what was asked. `data` stays as written; it is what
-- Meta receives.
--
-- An account whose templates were never read has no copy to check against:
-- its messages go as written, and Meta judges them.
create function public.render_whatsapp_template() returns trigger
language plpgsql
set search_path to ''
as $$
declare
  _data jsonb := new.content->'data';
  _name text := new.content #>> '{data,name}';
  _language text := new.content #>> '{data,language,code}';
  _components jsonb;
  _key text;
  _template public.whatsapp_templates;
  _header jsonb;
  _part jsonb;
begin
  if new.service <> 'whatsapp' then
    return new;
  end if;

  if jsonb_typeof(_data) is distinct from 'object'
    or _name is null or _language is null then
    raise exception using
      errcode = 'check_violation',
      message = 'A template message needs data.name and data.language.code',
      hint = '{"type": "data", "kind": "template", "data": {"name": "...", "language": {"code": "es_AR"}, "components": [...]}}';
  end if;

  select k into _key
  from jsonb_object_keys(_data) as k
  where k not in ('name', 'language', 'components', 'namespace')
  limit 1;

  if _key is not null then
    raise exception using
      errcode = 'check_violation',
      message = format('Unexpected key "%s" in the template''s data', _key),
      hint = 'Its values go in data.components: {"type": "body", "parameters": [{"type": "text", "text": "..."}]}';
  end if;

  _components := coalesce(_data->'components', '[]'::jsonb);

  if jsonb_typeof(_components) <> 'array' then
    raise exception using
      errcode = 'check_violation',
      message = 'The template''s data.components is not a list';
  end if;

  select t.* into _template
  from public.whatsapp_templates t
  join public.organizations_addresses a
    on a.organization_id = t.organization_id
    and a.extra->>'waba_id' = t.waba_id
  where a.organization_id = new.organization_id
    and a.service = 'whatsapp'
    and a.address = new.organization_address
    and t.name = _name
    and t.language = _language;

  if not found then
    if not exists (
      select 1
      from public.whatsapp_templates t
      join public.organizations_addresses a
        on a.organization_id = t.organization_id
        and a.extra->>'waba_id' = t.waba_id
      where a.organization_id = new.organization_id
        and a.service = 'whatsapp'
        and a.address = new.organization_address
    ) then
      return new;
    end if;

    raise exception using
      errcode = 'check_violation',
      message = format('The account has no template %s in %s', _name, _language),
      hint = 'Listing the account''s templates refreshes them: PUT /functions/v1/whatsapp-management/templates';
  end if;

  if _template.status <> 'APPROVED' then
    raise exception using
      errcode = 'check_violation',
      message = format(
        'The template %s (%s) is %s: only an approved template goes out',
        _name, _language, lower(_template.status)
      );
  end if;

  -- The contact told WhatsApp to stop this account's marketing messages
  -- (the user_preferences webhook, or a send refused for it): Meta would not
  -- deliver it.
  if _template.category = 'MARKETING' and exists (
    select 1
    from public.contacts_addresses c
    where c.organization_id = new.organization_id
      and c.organization_address = new.organization_address
      and c.service = 'whatsapp'
      and c.address = new.conversation_address
      and c.extra #>> '{user_preferences,marketing_messages,value}' = 'stop'
  ) then
    raise exception using
      errcode = 'check_violation',
      message = format(
        '%s stopped marketing messages from this account: the template %s (%s) is marketing',
        new.conversation_address, _name, _language
      ),
      hint = 'They can still get utility and authentication templates, and anything within 24h of their last message.';
  end if;

  _part := (
    select c from jsonb_array_elements(_template.components) c
    where c->>'type' = 'HEADER' limit 1
  );

  if coalesce(_part->>'format', 'TEXT') = 'TEXT' then
    _header := to_jsonb(public.fill_template_text(
      _name, 'header', _part->>'text',
      (select c->'parameters' from jsonb_array_elements(_components) c
       where c->>'type' = 'header' limit 1)
    ));
  else
    _header := jsonb_build_object('type', lower(_part->>'format'));
  end if;

  new.content := (new.content - 'text' - 'header' - 'footer' - 'buttons')
    || jsonb_strip_nulls(jsonb_build_object(
      'header', _header,
      'text', public.fill_template_text(
        _name, 'body',
        (select c->>'text' from jsonb_array_elements(_template.components) c
         where c->>'type' = 'BODY' limit 1),
        (select c->'parameters' from jsonb_array_elements(_components) c
         where c->>'type' = 'body' limit 1)
      ),
      'footer', (
        select c->>'text' from jsonb_array_elements(_template.components) c
        where c->>'type' = 'FOOTER' limit 1
      ),
      'buttons', (
        select jsonb_agg(jsonb_build_object(
          'type', lower(b->>'type'),
          'title', b->>'text'
        ))
        from jsonb_array_elements(_template.components) c,
          jsonb_array_elements(c->'buttons') b
        where c->>'type' = 'BUTTONS'
      )
    ));

  return new;
end;
$$;

-- Named to sort after handle_new_message: BEFORE triggers fire alphabetically,
-- and that one fills in the service and the account. Only the rows the
-- dispatch trigger sends: history and echoes were already sent, and are
-- stored as they came.
create trigger render_whatsapp_template
before insert
on public.messages
for each row
when (
  new.sender_address is null
  and (new.status ->> 'pending') is not null
  and new.content ->> 'internal' is null
  and new.content ->> 'kind' = 'template'
)
execute function public.render_whatsapp_template();
