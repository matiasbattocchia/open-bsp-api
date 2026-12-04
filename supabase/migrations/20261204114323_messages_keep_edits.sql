set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.keep_message_edits()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
declare
  -- What this update itself stamps; a status it does not write is the row's.
  _patch jsonb := case
    when new.status is distinct from old.status then new.status
    else '{}'::jsonb
  end;
begin
  if _patch ? 'edited' or _patch ? 'deleted' then
    new.timestamp := old.timestamp;
  end if;

  if _patch ? 'edited' then
    if (old.status->>'edited')::timestamptz
      >= (_patch->>'edited')::timestamptz
    then
      new.content := old.content;
      new.status := new.status - 'edited';
    else
      -- An absent `mentions` is null, which the merge takes as removal: the
      -- edit's mentions replace the message's.
      new.content := jsonb_build_object(
        'text', new.content->'text',
        'mentions', new.content->'mentions'
      );
    end if;
  elsif old.status ? 'edited' then
    new.content := new.content - 'text' - 'mentions';
  end if;

  return new;
end;
$function$
;

CREATE TRIGGER keep_edits BEFORE UPDATE ON public.messages FOR EACH ROW WHEN (((old.status ? 'edited'::text) OR (new.status ? 'edited'::text) OR (new.status ? 'deleted'::text))) EXECUTE FUNCTION public.keep_message_edits();


