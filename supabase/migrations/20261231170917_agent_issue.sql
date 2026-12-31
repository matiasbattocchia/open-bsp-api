alter table "public"."agents" add column "issue" jsonb;

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.keep_agent_issue()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
begin
  if new.extra is distinct from old.extra
    or new.vault is distinct from old.vault
  then
    new.issue := null;
  elsif current_role not in ('service_role', 'postgres', 'supabase_admin') then
    new.issue := old.issue;
  end if;

  return new;
end;
$function$
;

CREATE TRIGGER keep_issue BEFORE UPDATE ON public.agents FOR EACH ROW WHEN (((old.issue IS NOT NULL) OR (new.issue IS NOT NULL))) EXECUTE FUNCTION public.keep_agent_issue();

CREATE TRIGGER notify_agent_issue AFTER UPDATE ON public.agents FOR EACH ROW WHEN (((((new.issue ->> 'failures'::text))::integer >= 3) AND (COALESCE(((old.issue ->> 'failures'::text))::integer, 0) < 3))) EXECUTE FUNCTION public.edge_function('/notifications', 'post');


