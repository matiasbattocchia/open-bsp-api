-- The stored files a jsonb value holds, by their names in the media bucket
-- (organizations/<org>/attachments/<file>): every internal://media/ link in
-- it, wherever it sits. A file part, an artifact, a v0 message's media, a post's
-- data, a tool call's arguments written as a string or a link in a text: read
-- as text, all of them are the same link, ended by the quote that closes its
-- string, the backslash before that quote inside a string, or a space. A link
-- closing a sentence leaves its punctuation: no file name ends in one.
-- Immutable, for the index on messages (messages_media_files_idx).
create function public.media_files(value jsonb) returns text[]
language sql
immutable
parallel safe
set search_path to ''
as $$
  select coalesce(
    array_agg(distinct regexp_replace(m[1], '[.,;:!?)]+$', '')),
    '{}'
  )
  from regexp_matches(
    value::text, 'internal://media/([^"\\[:space:]]+)', 'g'
  ) m;
$$;

-- A message's stored files are its organization's: the functions that send,
-- describe or publish a file read it by its uri with a client RLS does not
-- bind, so a uri into another organization's folder is refused here. Links
-- (http/https) are the service's to fetch, and pass.
create function public.refuse_foreign_media() returns trigger
language plpgsql
set search_path to ''
as $$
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
$$;
