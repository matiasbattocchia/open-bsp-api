-- A plan change. An organization is billed by cycles, a month long from its
-- anchor (billing.subscriptions.cycle_anchor), in UTC days; usage is counted
-- by them. An upgrade takes effect at once. From a free plan it starts a
-- cycle that day, the anchor moving to it, and `amount` is the plan's price,
-- paid upfront (billing.complete_checkout) and invoiced at once; between paid
-- plans, `amount` is the price difference for the days left in the cycle, the
-- day of the change included, and goes on the cycle's invoice. A downgrade waits for the next
-- cycle, when the counters start over, so a plan's lower caps never meet a
-- cycle already past them, and leaves the anchor where it is. A cycle's
-- included quantity blends its plans by the days each was in force, which
-- these rows date.
--
-- Every change is written `scheduled` and made by
-- billing.apply_subscription_changes once `effective_at` has come: right away
-- for an upgrade, by the hourly cron for a downgrade. One change waits at a
-- time, and a new one cancels it. The billing edge function writes them, with
-- the service role.
create table billing.subscription_changes (
  id uuid default gen_random_uuid() not null,
  organization_id uuid not null,
  from_plan_id text,
  to_plan_id text not null,
  status text not null default 'scheduled',
  effective_at timestamp with time zone not null,
  amount numeric not null default 0,
  -- Who asked: a member's agent, or null for the service role (a payment, an
  -- operator).
  agent_id uuid,
  applied_at timestamp with time zone,
  created_at timestamp with time zone default now() not null,
  updated_at timestamp with time zone default now() not null
);

alter table only billing.subscription_changes
add constraint subscription_changes_pkey
primary key (id);

alter table only billing.subscription_changes
add constraint subscription_changes_organization_id_fkey
foreign key (organization_id)
references public.organizations(id)
on delete cascade;

alter table only billing.subscription_changes
add constraint subscription_changes_from_plan_id_fkey
foreign key (from_plan_id)
references billing.plans(id);

alter table only billing.subscription_changes
add constraint subscription_changes_to_plan_id_fkey
foreign key (to_plan_id)
references billing.plans(id);

alter table only billing.subscription_changes
add constraint subscription_changes_agent_id_fkey
foreign key (organization_id, agent_id)
references public.agents(organization_id, id);

alter table only billing.subscription_changes
add constraint subscription_changes_status_check
check (status in ('scheduled', 'applied', 'canceled'));

create unique index subscription_changes_scheduled_key
on billing.subscription_changes
using btree (organization_id)
where status = 'scheduled';

create index subscription_changes_organization_id_effective_at_idx
on billing.subscription_changes
using btree (organization_id, effective_at);

create trigger set_updated_at
before update
on billing.subscription_changes
for each row
execute function public.moddatetime('updated_at');

-- The invoice of a change that charges (06-10, created before this table).
alter table only billing.invoices
add constraint invoices_subscription_change_id_fkey
foreign key (subscription_change_id)
references billing.subscription_changes(id);
