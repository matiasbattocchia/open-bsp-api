set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.claim_publishing(message_id uuid, lease interval)
 RETURNS jsonb
 LANGUAGE sql
 SET search_path TO ''
AS $function$
  update public.messages m
  set status = jsonb_build_object('publishing', now())
  where m.id = claim_publishing.message_id
    and m.status ? 'pending'
    and (
      m.status->>'publishing' is null
      or (m.status->>'publishing')::timestamptz < now() - claim_publishing.lease
    )
  returning m.status;
$function$
;


