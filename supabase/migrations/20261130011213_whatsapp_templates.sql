
  create table "public"."whatsapp_templates" (
    "organization_id" uuid not null,
    "waba_id" text not null,
    "name" text not null,
    "language" text not null,
    "id" text not null,
    "status" text not null,
    "category" text,
    "components" jsonb not null default '[]'::jsonb,
    "updated_at" timestamp with time zone not null default now()
      );


alter table "public"."whatsapp_templates" enable row level security;

CREATE UNIQUE INDEX whatsapp_templates_pkey ON public.whatsapp_templates USING btree (organization_id, waba_id, name, language);

alter table "public"."whatsapp_templates" add constraint "whatsapp_templates_pkey" PRIMARY KEY using index "whatsapp_templates_pkey";

alter table "public"."whatsapp_templates" add constraint "whatsapp_templates_organization_id_fkey" FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE not valid;

alter table "public"."whatsapp_templates" validate constraint "whatsapp_templates_organization_id_fkey";

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.fill_template_text(_template text, _part text, _text text, _values jsonb)
 RETURNS text
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO ''
AS $function$
declare
  _count integer;
  _given integer;
  _filled text := _text;
begin
  if _text is null or _text ~ '\{\{\s*[A-Za-z_]\w*\s*\}\}' then
    return _text;
  end if;

  if _values is not null and jsonb_typeof(_values) <> 'array' then
    raise exception using
      errcode = 'check_violation',
      message = format('The %s parameters of the template %s are not a list', _part, _template);
  end if;

  select count(distinct m[1]) into _count
  from regexp_matches(_text, '\{\{(\d+)\}\}', 'g') as m;
  _given := coalesce(jsonb_array_length(_values), 0);

  if _count <> _given then
    raise exception using
      errcode = 'check_violation',
      message = format(
        'The template %s takes %s value(s) in its %s; %s given',
        _template, _count, _part, _given
      ),
      hint = format(
        'Give them in order in data.components: {"type": "%s", "parameters": [{"type": "text", "text": "..."}]}',
        _part
      );
  end if;

  for _i in 1.._count loop
    _filled := replace(
      _filled,
      '{{' || _i || '}}',
      coalesce(public.template_value_text(_values->(_i - 1)), '')
    );
  end loop;

  return _filled;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.render_whatsapp_template()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION public.template_value_text(_value jsonb)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO ''
AS $function$
  select case _value->>'type'
    when 'text' then _value->>'text'
    when 'currency' then _value #>> '{currency,fallback_value}'
    when 'date_time' then _value #>> '{date_time,fallback_value}'
  end
$function$
;

grant delete on table "public"."whatsapp_templates" to "anon";

grant insert on table "public"."whatsapp_templates" to "anon";

grant references on table "public"."whatsapp_templates" to "anon";

grant select on table "public"."whatsapp_templates" to "anon";

grant trigger on table "public"."whatsapp_templates" to "anon";

grant truncate on table "public"."whatsapp_templates" to "anon";

grant update on table "public"."whatsapp_templates" to "anon";

grant delete on table "public"."whatsapp_templates" to "authenticated";

grant insert on table "public"."whatsapp_templates" to "authenticated";

grant references on table "public"."whatsapp_templates" to "authenticated";

grant select on table "public"."whatsapp_templates" to "authenticated";

grant trigger on table "public"."whatsapp_templates" to "authenticated";

grant truncate on table "public"."whatsapp_templates" to "authenticated";

grant update on table "public"."whatsapp_templates" to "authenticated";

grant delete on table "public"."whatsapp_templates" to "service_role";

grant insert on table "public"."whatsapp_templates" to "service_role";

grant references on table "public"."whatsapp_templates" to "service_role";

grant select on table "public"."whatsapp_templates" to "service_role";

grant trigger on table "public"."whatsapp_templates" to "service_role";

grant truncate on table "public"."whatsapp_templates" to "service_role";

grant update on table "public"."whatsapp_templates" to "service_role";


  create policy "members can read their orgs templates"
  on "public"."whatsapp_templates"
  as permissive
  for select
  to authenticated, anon
using ((organization_id IN ( SELECT public.get_authorized_orgs('member'::public.role) AS get_authorized_orgs)));


CREATE TRIGGER render_whatsapp_template BEFORE INSERT ON public.messages FOR EACH ROW WHEN (((new.sender_address IS NULL) AND ((new.status ->> 'pending'::text) IS NOT NULL) AND ((new.content ->> 'internal'::text) IS NULL) AND ((new.content ->> 'kind'::text) = 'template'::text))) EXECUTE FUNCTION public.render_whatsapp_template();


