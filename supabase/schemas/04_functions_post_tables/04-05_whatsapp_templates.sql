-- An account's copy of one of its templates (public.whatsapp_templates), by
-- its name and language: null when the copy has none.
create function public.whatsapp_template_of(
  organization_id uuid,
  organization_address text,
  name text,
  language text
) returns public.whatsapp_templates
language sql
stable
set search_path to ''
as $$
  select t.*
  from public.whatsapp_templates t
  join public.organizations_addresses a
    on a.organization_id = t.organization_id
    and a.extra->>'waba_id' = t.waba_id
  where a.organization_id = whatsapp_template_of.organization_id
    and a.service = 'whatsapp'
    and a.address = whatsapp_template_of.organization_address
    and t.name = whatsapp_template_of.name
    and t.language = whatsapp_template_of.language
$$;

-- Whether the account's templates were ever read: one whose copy is empty
-- has nothing to check a template message against.
create function public.whatsapp_templates_known(
  organization_id uuid,
  organization_address text
) returns boolean
language sql
stable
set search_path to ''
as $$
  select exists (
    select 1
    from public.whatsapp_templates t
    join public.organizations_addresses a
      on a.organization_id = t.organization_id
      and a.extra->>'waba_id' = t.waba_id
    where a.organization_id = whatsapp_templates_known.organization_id
      and a.service = 'whatsapp'
      and a.address = whatsapp_templates_known.organization_address
  )
$$;

-- Whether a contact told WhatsApp to stop the account's marketing messages
-- (the user_preferences webhook, or a send refused for it), and has not
-- resumed them since.
create function public.stopped_marketing(
  organization_id uuid,
  organization_address text,
  address text
) returns boolean
language sql
stable
set search_path to ''
as $$
  select exists (
    select 1
    from public.contacts_addresses c
    where c.organization_id = stopped_marketing.organization_id
      and c.organization_address = stopped_marketing.organization_address
      and c.service = 'whatsapp'
      and c.address = stopped_marketing.address
      and c.extra #>> '{marketing_messages,value}' = 'stop'
  )
$$;

-- What is wrong with a template message's values for the template, as
-- [message, hint], or null when they fit: its own parts' (see
-- template_parts_problem), then its carousel's cards' (see
-- template_cards_problem). Meta refuses a message without them.
create function public.whatsapp_template_problem(
  _template public.whatsapp_templates,
  _content jsonb
) returns text[]
language sql
stable
set search_path to ''
as $$
  with given as (
    select coalesce(_content #> '{data,components}', '[]'::jsonb) as components
  )
  select case
    when jsonb_typeof(g.components) <> 'array' then
      array['The template''s data.components is not a list', null]
    else coalesce(
      public.template_parts_problem(
        _template.name, _template.components, g.components
      ),
      (
        select public.template_cards_problem(
          _template.name,
          c->'cards',
          (select v->'cards' from jsonb_array_elements(g.components) v
           where v->>'type' = 'carousel' limit 1)
        )
        from jsonb_array_elements(_template.components) c
        where c->>'type' = 'CAROUSEL' limit 1
      )
    )
  end
  from given g
$$;

-- A template message's content filled from the template: `text`, `header`,
-- `footer` and `buttons` (see fill_template_parts) and a carousel's `cards`,
-- each with its own. Values that don't fit the template raise (see
-- whatsapp_template_problem).
create function public.fill_whatsapp_template(
  _template public.whatsapp_templates,
  _content jsonb
) returns jsonb
language plpgsql
stable
set search_path to ''
as $$
declare
  _problem text[] := public.whatsapp_template_problem(_template, _content);
  _components jsonb := coalesce(_content #> '{data,components}', '[]'::jsonb);
begin
  if _problem[2] is not null then
    raise exception using
      errcode = 'check_violation',
      message = _problem[1],
      hint = _problem[2];
  elsif _problem is not null then
    raise exception using
      errcode = 'check_violation',
      message = _problem[1];
  end if;

  return (_content - 'text' - 'header' - 'footer' - 'buttons' - 'cards')
    || public.fill_template_parts(_template.components, _components)
    || jsonb_strip_nulls(jsonb_build_object(
      'cards', public.fill_template_cards(
        (select c->'cards' from jsonb_array_elements(_template.components) c
         where c->>'type' = 'CAROUSEL' limit 1),
        (select c->'cards' from jsonb_array_elements(_components) c
         where c->>'type' = 'carousel' limit 1)
      )
    ));
end;
$$;

-- A WhatsApp template message as the contact will see it. Before it is sent,
-- the template is looked up in the account's copy (public.whatsapp_templates)
-- and checked: it must exist, be approved, get all the values it takes (see
-- whatsapp_template_problem) and, if it is marketing, go to a contact who has
-- not stopped marketing messages. Its body goes into the content's text,
-- beside its header (a text, or {"type": "image"} and the like for media),
-- footer, buttons and cards, for whoever shows or reads the message later:
-- templates change, and a reply makes sense next to what was asked. `data`
-- stays as written; it is what Meta receives.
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

  _template := public.whatsapp_template_of(
    new.organization_id, new.organization_address, _name, _language
  );

  if _template is null then
    if not public.whatsapp_templates_known(
      new.organization_id, new.organization_address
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
  if _template.category = 'MARKETING' and public.stopped_marketing(
    new.organization_id, new.organization_address, new.conversation_address
  ) then
    raise exception using
      errcode = 'check_violation',
      message = format(
        '%s stopped marketing messages from this account: the template %s (%s) is marketing',
        new.conversation_address, _name, _language
      ),
      hint = 'They can still get utility and authentication templates, and anything within 24h of their last message.';
  end if;

  new.content := public.fill_whatsapp_template(_template, new.content);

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
