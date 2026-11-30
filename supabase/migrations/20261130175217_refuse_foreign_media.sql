set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.refuse_foreign_media()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  _folder text := 'internal://media/organizations/' || new.organization_id || '/';
  _uri text;
begin
  for _uri in
    select uri #>> '{}'
    from jsonb_path_query(new.content, '$.file.uri') uri
    union all
    select uri #>> '{}'
    from jsonb_path_query(new.content, '$.parts[*].file.uri') uri
  loop
    if _uri like 'internal://%'
      and (not starts_with(_uri, _folder) or _uri ~ '/\.\.(/|$)') then
      raise exception using
        errcode = 'check_violation',
        message = format('The file %s is not in the organization''s storage', _uri),
        hint = format(
          'Upload it to the media bucket under organizations/%s/ and send internal://media/organizations/%s/<name>',
          new.organization_id, new.organization_id
        );
    end if;
  end loop;

  return new;
end;
$function$
;

CREATE TRIGGER refuse_foreign_media BEFORE INSERT ON public.messages FOR EACH ROW WHEN (((new.content ? 'file'::text) OR ((new.content ->> 'type'::text) = 'parts'::text))) EXECUTE FUNCTION public.refuse_foreign_media();


