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
        'Give them in order in data.components: {"type": "%s", "parameters": [{"type": "text", "text": "..."}]}',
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
