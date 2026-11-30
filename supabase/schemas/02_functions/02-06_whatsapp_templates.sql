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

-- A template part's text with its numbered variables ({{1}}, {{2}}...) filled
-- by the values given for that part, which must be as many. A part with named
-- variables ({{name}}) is left as it is.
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
$$;
