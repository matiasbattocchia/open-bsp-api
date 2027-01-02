-- What a template value shows: a text as it is, a currency or a date as the
-- fallback WhatsApp prints (it localizes neither).
create function public.template_value_text(_value jsonb) returns text
language sql
immutable
set search_path to ''
as $$
  select case _value->>'type'
    when 'text' then _value->>'text'
    when 'currency' then _value #>> '{currency,fallback_value}'
    when 'date_time' then _value #>> '{date_time,fallback_value}'
  end
$$;

-- What is wrong with the values given for a template part's variables, as
-- [message, hint], or null when they fit. Named variables ({{name}}) take the
-- value with that parameter_name: each needs one, and each value names one.
-- Numbered ones ({{1}}, {{2}}...) take the values in order, which must be as
-- many; a parameter_name on them is ignored, as Meta does.
create function public.template_text_problem(
  _template text,
  _part text,
  _text text,
  _values jsonb
) returns text[]
language plpgsql
immutable
set search_path to ''
as $$
declare
  _count integer;
  _given integer;
  _names text[];
  _name text;
  _value jsonb;
begin
  if _text is null then
    return null;
  end if;

  if _values is not null and jsonb_typeof(_values) <> 'array' then
    return array[
      format('The %s parameters of the template %s are not a list', _part, _template),
      null
    ];
  end if;

  select array_agg(distinct m[1]) into _names
  from regexp_matches(_text, '\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}', 'g') as m;

  if _names is not null then
    for _value in select v from jsonb_array_elements(coalesce(_values, '[]')) v loop
      if _value->>'parameter_name' is null then
        return array[
          format(
            'The template %s takes named values in its %s: each needs a parameter_name',
            _template, _part
          ),
          format('{"type": "text", "parameter_name": "%s", "text": "..."}', _names[1])
        ];
      end if;

      if not _value->>'parameter_name' = any(_names) then
        return array[
          format(
            'The template %s has no variable {{%s}} in its %s',
            _template, _value->>'parameter_name', _part
          ),
          format('Its variables: %s', array_to_string(_names, ', '))
        ];
      end if;
    end loop;

    foreach _name in array _names loop
      if not exists (
        select 1 from jsonb_array_elements(coalesce(_values, '[]')) v
        where v->>'parameter_name' = _name
      ) then
        return array[
          format('The template %s has no value for {{%s}} in its %s', _template, _name, _part),
          format('{"type": "text", "parameter_name": "%s", "text": "..."}', _name)
        ];
      end if;
    end loop;

    return null;
  end if;

  select count(distinct m[1]) into _count
  from regexp_matches(_text, '\{\{(\d+)\}\}', 'g') as m;
  _given := coalesce(jsonb_array_length(_values), 0);

  if _count <> _given then
    return array[
      format(
        'The template %s takes %s value(s) in its %s; %s given',
        _template, _count, _part, _given
      ),
      format(
        'Give them in order in its components: {"type": "%s", "parameters": [{"type": "text", "text": "..."}]}',
        _part
      )
    ];
  end if;

  return null;
end;
$$;

-- The value given for a template button's link, whose url ends in a variable:
-- `_index` is the button's place among the template's, from 0. Null without
-- one.
create function public.template_link_value(_components jsonb, _index bigint)
returns text
language sql
immutable
set search_path to ''
as $$
  select nullif(c #>> '{parameters,0,text}', '')
  from jsonb_array_elements(_components) c
  where c->>'type' = 'button'
    and lower(c->>'sub_type') = 'url'
    and c->>'index' = _index::text
  limit 1
$$;

-- A template part's text with its variables filled by the values given for
-- that part, which fit it (see template_text_problem).
create function public.fill_template_text(_text text, _values jsonb)
returns text
language plpgsql
immutable
set search_path to ''
as $$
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
$$;

-- What is wrong with the values given (`_given`) for a template's parts, or
-- for those of one of its cards, as [message, hint], or null when they fit:
-- one for each variable of its texts (see template_text_problem), its header's
-- file, and the end of each link that is left open.
create function public.template_parts_problem(
  _template text,
  _parts jsonb,
  _given jsonb
) returns text[]
language sql
immutable
set search_path to ''
as $$
  select coalesce(
    public.template_text_problem(
      _template, 'header',
      (select c->>'text' from jsonb_array_elements(_parts) c
       where c->>'type' = 'HEADER'
         and coalesce(c->>'format', 'TEXT') = 'TEXT'
       limit 1),
      (select c->'parameters' from jsonb_array_elements(_given) c
       where c->>'type' = 'header' limit 1)
    ),
    (
      select array[
        format('The template %s needs the %s of its header', _template, h.kind),
        format(
          '{"type": "header", "parameters": [{"type": "%1$s", "%1$s": {"link": "..."}}]}',
          h.kind
        )
      ]
      from (
        select lower(c->>'format') as kind
        from jsonb_array_elements(_parts) c
        where c->>'type' = 'HEADER'
          and c->>'format' in ('IMAGE', 'VIDEO', 'DOCUMENT')
        limit 1
      ) h
      where not jsonb_path_exists(
        _given,
        '$[*] ? (@.type == "header").parameters[*] ? (@.type == $kind)',
        jsonb_build_object('kind', h.kind)
      )
    ),
    public.template_text_problem(
      _template, 'body',
      (select c->>'text' from jsonb_array_elements(_parts) c
       where c->>'type' = 'BODY' limit 1),
      (select c->'parameters' from jsonb_array_elements(_given) c
       where c->>'type' = 'body' limit 1)
    ),
    (
      select array[
        format(
          'The template %s needs the end of the link of its button "%s"',
          _template, b.button->>'text'
        ),
        format(
          '{"type": "button", "sub_type": "url", "index": "%s", "parameters": [{"type": "text", "text": "..."}]}',
          b.place - 1
        )
      ]
      from jsonb_array_elements(_parts) c,
        jsonb_array_elements(c->'buttons') with ordinality b(button, place)
      where c->>'type' = 'BUTTONS'
        and b.button->>'url' like '%{{%'
        and public.template_link_value(_given, b.place - 1) is null
      order by b.place
      limit 1
    )
  )
$$;

-- A template's parts, or those of one of its cards, as the contact will see
-- them: `text` (the body), `header` (a text, or {"type": "image"} and the
-- like for media), `footer` and `buttons`, a link's with its whole url. The
-- values given fit them (see template_parts_problem).
create function public.fill_template_parts(_parts jsonb, _given jsonb)
returns jsonb
language sql
immutable
set search_path to ''
as $$
  select jsonb_strip_nulls(jsonb_build_object(
    'header', (
      select case
        when coalesce(c->>'format', 'TEXT') = 'TEXT' then
          to_jsonb(public.fill_template_text(
            c->>'text',
            (select g->'parameters' from jsonb_array_elements(_given) g
             where g->>'type' = 'header' limit 1)
          ))
        else jsonb_build_object('type', lower(c->>'format'))
      end
      from jsonb_array_elements(_parts) c
      where c->>'type' = 'HEADER' limit 1
    ),
    'text', public.fill_template_text(
      (select c->>'text' from jsonb_array_elements(_parts) c
       where c->>'type' = 'BODY' limit 1),
      (select c->'parameters' from jsonb_array_elements(_given) c
       where c->>'type' = 'body' limit 1)
    ),
    'footer', (
      select c->>'text' from jsonb_array_elements(_parts) c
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
                || public.template_link_value(_given, b.place - 1)
            else b.button->>'url'
          end
        )
        order by b.place
      )
      from jsonb_array_elements(_parts) c,
        jsonb_array_elements(c->'buttons') with ordinality b(button, place)
      where c->>'type' = 'BUTTONS'
    )
  ))
$$;

-- What is wrong with the cards given for a template's carousel, as
-- [message, hint], or null when they fit: there must be one for each of the
-- template's, named by its place (`card_index`, from 0), with the values that
-- card takes (see template_parts_problem). Cards that show products are the
-- exception: a message brings as many as it shows, whatever the template was
-- made with, each like the template's first.
create function public.template_cards_problem(
  _template text,
  _cards jsonb,
  _given jsonb
) returns text[]
language plpgsql
immutable
set search_path to ''
as $$
declare
  _hint constant text :=
    '{"type": "carousel", "cards": [{"card_index": 0, "components": [...]}, ...]}';
  _count integer := jsonb_array_length(_cards);
  _card jsonb;
  _components jsonb;
  _problem text[];
begin
  if jsonb_typeof(_given) is distinct from 'array' then
    return array[format('The template %s needs its %s cards', _template, _count), _hint];
  end if;

  if jsonb_array_length(_given) <> _count and not jsonb_path_exists(
    _cards, '$[0].components[*] ? (@.format == "PRODUCT")'
  ) then
    return array[
      format(
        'The template %s takes %s cards; %s given',
        _template, _count, jsonb_array_length(_given)
      ),
      _hint
    ];
  end if;

  for _place in 0..jsonb_array_length(_given) - 1 loop
    _card := (
      select c from jsonb_array_elements(_given) c
      where c->>'card_index' = _place::text limit 1
    );

    if _card is null then
      return array[
        format('The template %s is missing the card with card_index %s', _template, _place),
        _hint
      ];
    end if;

    _components := coalesce(_card->'components', '[]'::jsonb);

    if jsonb_typeof(_components) <> 'array' then
      return array[
        format('The components of card %s of the template %s are not a list', _place, _template),
        _hint
      ];
    end if;

    _problem := public.template_parts_problem(
      format('%s (card_index %s)', _template, _place),
      coalesce(_cards->_place, _cards->0)->'components',
      _components
    );

    if _problem is not null then
      return _problem;
    end if;
  end loop;

  return null;
end;
$$;

-- A carousel's cards as the contact will see them, in their order, each with
-- its own header, text and buttons (see fill_template_parts). Null when the
-- template has none.
create function public.fill_template_cards(_cards jsonb, _given jsonb)
returns jsonb
language sql
immutable
set search_path to ''
as $$
  select jsonb_agg(
    public.fill_template_parts(
      coalesce(_cards->g.place, _cards->0)->'components',
      coalesce(g.card->'components', '[]'::jsonb)
    )
    order by g.place
  )
  from (
    select c as card, (c->>'card_index')::integer as place
    from jsonb_array_elements(_given) c
    where _cards is not null
  ) g
$$;
