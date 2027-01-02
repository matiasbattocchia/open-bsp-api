drop function if exists "public"."fill_template_text"(_template text, _part text, _text text, _values jsonb);

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.fill_template_text(_text text, _values jsonb)
 RETURNS text
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO ''
AS $function$
declare
  _names text[];
  _name text;
  _filled text := _text;
begin
  if _text is null then
    return null;
  end if;

  select array_agg(distinct m[1]) into _names
  from regexp_matches(_text, '\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}', 'g') as m;

  if _names is not null then
    foreach _name in array _names loop
      _filled := replace(
        _filled,
        '{{' || _name || '}}',
        coalesce(public.template_value_text((
          select v from jsonb_array_elements(_values) v
          where v->>'parameter_name' = _name limit 1
        )), '')
      );
    end loop;

    return _filled;
  end if;

  for _i in 1..coalesce(jsonb_array_length(_values), 0) loop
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

CREATE OR REPLACE FUNCTION public.template_link_value(_components jsonb, _index bigint)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO ''
AS $function$
  select nullif(c #>> '{parameters,0,text}', '')
  from jsonb_array_elements(_components) c
  where c->>'type' = 'button'
    and lower(c->>'sub_type') = 'url'
    and c->>'index' = _index::text
  limit 1
$function$
;

CREATE OR REPLACE FUNCTION public.fill_whatsapp_template(_template public.whatsapp_templates, _content jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
declare
  _problem text[] := public.whatsapp_template_problem(_template, _content);
  _components jsonb := coalesce(_content #> '{data,components}', '[]'::jsonb);
  _header jsonb;
  _part jsonb;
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

  _part := (
    select c from jsonb_array_elements(_template.components) c
    where c->>'type' = 'HEADER' limit 1
  );

  if coalesce(_part->>'format', 'TEXT') = 'TEXT' then
    _header := to_jsonb(public.fill_template_text(
      _part->>'text',
      (select c->'parameters' from jsonb_array_elements(_components) c
       where c->>'type' = 'header' limit 1)
    ));
  else
    _header := jsonb_build_object('type', lower(_part->>'format'));
  end if;

  return (_content - 'text' - 'header' - 'footer' - 'buttons')
    || jsonb_strip_nulls(jsonb_build_object(
      'header', _header,
      'text', public.fill_template_text(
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
        select jsonb_agg(
          jsonb_build_object(
            'type', lower(b.button->>'type'),
            'title', b.button->>'text',
            'url', case
              when b.button->>'url' like '%{{%' then
                split_part(b.button->>'url', '{{', 1)
                  || public.template_link_value(_components, b.place - 1)
              else b.button->>'url'
            end
          )
          order by b.place
        )
        from jsonb_array_elements(_template.components) c,
          jsonb_array_elements(c->'buttons') with ordinality b(button, place)
        where c->>'type' = 'BUTTONS'
      )
    ));
end;
$function$
;

CREATE OR REPLACE FUNCTION public.whatsapp_template_problem(_template public.whatsapp_templates, _content jsonb)
 RETURNS text[]
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  with given as (
    select coalesce(_content #> '{data,components}', '[]'::jsonb) as components
  )
  select case
    when jsonb_typeof(g.components) <> 'array' then
      array['The template''s data.components is not a list', null]
    else coalesce(
      public.template_text_problem(
        _template.name, 'header',
        (select c->>'text' from jsonb_array_elements(_template.components) c
         where c->>'type' = 'HEADER'
           and coalesce(c->>'format', 'TEXT') = 'TEXT'
         limit 1),
        (select c->'parameters' from jsonb_array_elements(g.components) c
         where c->>'type' = 'header' limit 1)
      ),
      (
        select array[
          format('The template %s needs the %s of its header', _template.name, h.kind),
          format(
            '{"type": "header", "parameters": [{"type": "%1$s", "%1$s": {"link": "..."}}]}',
            h.kind
          )
        ]
        from (
          select lower(c->>'format') as kind
          from jsonb_array_elements(_template.components) c
          where c->>'type' = 'HEADER'
            and c->>'format' in ('IMAGE', 'VIDEO', 'DOCUMENT')
          limit 1
        ) h
        where not jsonb_path_exists(
          g.components,
          '$[*] ? (@.type == "header").parameters[*] ? (@.type == $kind)',
          jsonb_build_object('kind', h.kind)
        )
      ),
      public.template_text_problem(
        _template.name, 'body',
        (select c->>'text' from jsonb_array_elements(_template.components) c
         where c->>'type' = 'BODY' limit 1),
        (select c->'parameters' from jsonb_array_elements(g.components) c
         where c->>'type' = 'body' limit 1)
      ),
      (
        select array[
          format(
            'The template %s needs the end of the link of its button "%s"',
            _template.name, b.button->>'text'
          ),
          format(
            '{"type": "button", "sub_type": "url", "index": "%s", "parameters": [{"type": "text", "text": "..."}]}',
            b.place - 1
          )
        ]
        from jsonb_array_elements(_template.components) c,
          jsonb_array_elements(c->'buttons') with ordinality b(button, place)
        where c->>'type' = 'BUTTONS'
          and b.button->>'url' like '%{{%'
          and public.template_link_value(g.components, b.place - 1) is null
        order by b.place
        limit 1
      )
    )
  end
  from given g
$function$
;


