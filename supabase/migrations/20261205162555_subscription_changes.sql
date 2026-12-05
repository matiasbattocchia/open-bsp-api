
  create table "billing"."subscription_changes" (
    "id" uuid not null default gen_random_uuid(),
    "organization_id" uuid not null,
    "from_plan_id" text,
    "to_plan_id" text not null,
    "status" text not null default 'scheduled'::text,
    "effective_at" timestamp with time zone not null,
    "amount" numeric not null default 0,
    "agent_id" uuid,
    "applied_at" timestamp with time zone,
    "created_at" timestamp with time zone not null default now(),
    "updated_at" timestamp with time zone not null default now()
      );


alter table "billing"."subscription_changes" enable row level security;

CREATE INDEX subscription_changes_organization_id_effective_at_idx ON billing.subscription_changes USING btree (organization_id, effective_at);

CREATE UNIQUE INDEX subscription_changes_pkey ON billing.subscription_changes USING btree (id);

CREATE UNIQUE INDEX subscription_changes_scheduled_key ON billing.subscription_changes USING btree (organization_id) WHERE (status = 'scheduled'::text);

alter table "billing"."subscription_changes" add constraint "subscription_changes_pkey" PRIMARY KEY using index "subscription_changes_pkey";

alter table "billing"."subscription_changes" add constraint "subscription_changes_agent_id_fkey" FOREIGN KEY (organization_id, agent_id) REFERENCES public.agents(organization_id, id) not valid;

alter table "billing"."subscription_changes" validate constraint "subscription_changes_agent_id_fkey";

alter table "billing"."subscription_changes" add constraint "subscription_changes_from_plan_id_fkey" FOREIGN KEY (from_plan_id) REFERENCES billing.plans(id) not valid;

alter table "billing"."subscription_changes" validate constraint "subscription_changes_from_plan_id_fkey";

alter table "billing"."subscription_changes" add constraint "subscription_changes_organization_id_fkey" FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE not valid;

alter table "billing"."subscription_changes" validate constraint "subscription_changes_organization_id_fkey";

alter table "billing"."subscription_changes" add constraint "subscription_changes_status_check" CHECK ((status = ANY (ARRAY['scheduled'::text, 'applied'::text, 'canceled'::text]))) not valid;

alter table "billing"."subscription_changes" validate constraint "subscription_changes_status_check";

alter table "billing"."subscription_changes" add constraint "subscription_changes_to_plan_id_fkey" FOREIGN KEY (to_plan_id) REFERENCES billing.plans(id) not valid;

alter table "billing"."subscription_changes" validate constraint "subscription_changes_to_plan_id_fkey";

set check_function_bodies = off;

CREATE OR REPLACE FUNCTION billing.apply_subscription_changes(_organization_id uuid DEFAULT NULL::uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  _change record;
  _tier billing.tiers%rowtype;
  _applied integer := 0;
begin
  for _change in
    select
      c.id,
      c.organization_id,
      c.to_plan_id,
      p.min_tier,
      p.price > coalesce(f.price, 0) as is_upgrade
    from billing.subscription_changes c
    join billing.plans p on p.id = c.to_plan_id
    left join billing.plans f on f.id = c.from_plan_id
    where c.status = 'scheduled'
      and c.effective_at <= now()
      and (_organization_id is null or c.organization_id = _organization_id)
    order by c.effective_at
    for update of c skip locked
  loop
    select t.* into _tier
    from billing.tiers t
    where t.active = true
      and t.level >= _change.min_tier
    order by t.level asc
    limit 1;

    if not found then
      raise exception 'No active tier found for plan %', _change.to_plan_id;
    end if;

    update billing.subscriptions s
    set plan_id = _change.to_plan_id,
        tier_id = case
          when _change.is_upgrade and (
            select t.level from billing.tiers t where t.id = s.tier_id
          ) > _tier.level then s.tier_id
          else _tier.id
        end
    where s.organization_id = _change.organization_id;

    update billing.subscription_changes
    set status = 'applied',
        applied_at = now()
    where id = _change.id;

    _applied := _applied + 1;
  end loop;

  return _applied;
end;
$function$
;

grant select on table "billing"."subscription_changes" to "anon";

grant select on table "billing"."subscription_changes" to "authenticated";

grant insert on table "billing"."subscription_changes" to "service_role";

grant select on table "billing"."subscription_changes" to "service_role";

grant update on table "billing"."subscription_changes" to "service_role";


  create policy "owners can read their org subscription changes"
  on "billing"."subscription_changes"
  as permissive
  for select
  to authenticated, anon
using ((organization_id IN ( SELECT public.get_authorized_orgs('owner'::public.role) AS get_authorized_orgs)));


CREATE TRIGGER set_updated_at BEFORE UPDATE ON billing.subscription_changes FOR EACH ROW EXECUTE FUNCTION public.moddatetime('updated_at');


-- A new billing function is born executable by PUBLIC: hand-written, see
-- 06-40_grants.sql.
revoke execute on all functions in schema billing from public;

grant execute on all functions in schema billing to service_role;
