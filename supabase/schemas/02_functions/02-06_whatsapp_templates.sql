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

-- A template part's text with its variables filled by the values given for
-- that part. Named variables ({{name}}) take the value with that
-- parameter_name: each needs one, and each value names one. Numbered ones
-- ({{1}}, {{2}}...) take the values in order, which must be as many; a
-- parameter_name on them is ignored, as Meta does.
create function public.fill_template_text(
  _template text,
  _part text,
  _text text,
  _values jsonb
) returns text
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
  _filled text := _text;
begin
  if _text is null then
    return null;
  end if;

  if _values is not null and jsonb_typeof(_values) <> 'array' then
    raise exception using
      errcode = 'check_violation',
      message = format('The %s parameters of the template %s are not a list', _part, _template);
  end if;

  select array_agg(distinct m[1]) into _names
  from regexp_matches(_text, '\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}', 'g') as m;

  if _names is not null then
    for _value in select v from jsonb_array_elements(coalesce(_values, '[]')) v loop
      if _value->>'parameter_name' is null then
        raise exception using
          errcode = 'check_violation',
          message = format(
            'The template %s takes named values in its %s: each needs a parameter_name',
            _template, _part
          ),
          hint = format(
            '{"type": "text", "parameter_name": "%s", "text": "..."}',
            _names[1]
          );
      end if;

      if not _value->>'parameter_name' = any(_names) then
        raise exception using
          errcode = 'check_violation',
          message = format(
            'The template %s has no variable {{%s}} in its %s',
            _template, _value->>'parameter_name', _part
          ),
          hint = format('Its variables: %s', array_to_string(_names, ', '));
      end if;
    end loop;

    foreach _name in array _names loop
      _value := (
        select v from jsonb_array_elements(coalesce(_values, '[]')) v
        where v->>'parameter_name' = _name limit 1
      );

      if _value is null then
        raise exception using
          errcode = 'check_violation',
          message = format(
            'The template %s has no value for {{%s}} in its %s',
            _template, _name, _part
          ),
          hint = format(
            '{"type": "text", "parameter_name": "%s", "text": "..."}',
            _name
          );
      end if;

      _filled := replace(
        _filled,
        '{{' || _name || '}}',
        coalesce(public.template_value_text(_value), '')
      );
    end loop;

    return _filled;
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
$$;
