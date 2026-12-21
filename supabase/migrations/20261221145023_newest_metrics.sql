set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.newest_metrics(p_organization_id uuid, p_service public.service, p_address text, p_since timestamp with time zone)
 RETURNS SETOF public.metrics
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select distinct on (
    m.conversation_id, m.metric, m.dimension, m.breakdown, m.period,
    m.timestamp
  ) m.*
  from public.metrics m
  where m.organization_id = p_organization_id
    and m.service = p_service
    and m.organization_address = p_address
    and m.timestamp >= p_since
  order by
    m.conversation_id, m.metric, m.dimension, m.breakdown, m.period,
    m.timestamp, m.created_at desc;
$function$
;

