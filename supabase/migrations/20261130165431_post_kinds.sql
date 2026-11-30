set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.keep_stored_media()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
begin
  if new.content->>'kind' = 'media_placeholder'
    and old.content->'file'->>'uri' is not null then
    new.content := old.content;
  elsif new.content->>'type' = 'file'
    and old.content->>'kind' = 'media_placeholder' then
    new.content := new.content || '{"data": null}'::jsonb;
  end if;

  return new;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.limit_text_length()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  -- A post, a reel and a story are the account's posts (a carousel's kind is
  -- post): their caption takes a post's limit.
  _type text := case
    when new.content->>'kind' = 'comment' then 'comment'
    when new.content->>'kind' in ('post', 'reel', 'story') then 'post'
    else new.content->>'type'
  end;
  _limit integer := public.text_limit(new.service, _type);
  _length integer := char_length(new.content->>'text');
begin
  if _length > _limit then
    raise exception using
      errcode = 'check_violation',
      message = format(
        '%s is %s characters long; %s sends at most %s',
        case _type
          when 'file' then 'The caption'
          when 'post' then 'The caption'
          when 'comment' then 'The comment'
          else 'The text'
        end,
        _length, new.service, _limit
      ),
      hint = case _type
        when 'comment' then 'Shorten it: a comment goes out whole.'
        when 'post' then 'Shorten it: a caption goes out whole.'
        else 'Split it into several messages.'
      end;
  end if;

  return new;
end;
$function$
;


