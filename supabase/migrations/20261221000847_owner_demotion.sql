set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.prevent_last_owner_deletion()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  owner_count int;
begin
  -- Skip the check for an organization being deleted: marked deleted, its
  -- members going with the rest (reap_data), or its row going (a cascade,
  -- which holds the row locked).
  if old.role = 'owner' and exists (
    select 1 from public.organizations
    where id = old.organization_id
      and deleted_at is null
    for update skip locked
  ) then
    -- An agents row IS a member (invitations are their own table), and an
    -- owner is a person: `user_id is not null`.
    select count(*) into owner_count
    from public.agents
    where organization_id = old.organization_id
      and role = 'owner'
      and user_id is not null
      and deleted_at is null
      and id <> old.id;

    if owner_count = 0 then
      raise exception 'Cannot delete the last owner of an organization';
    end if;
  end if;

  -- What a before trigger returns is what gets written: the update as asked,
  -- or the row the deletion goes ahead with.
  if tg_op = 'UPDATE' then
    return new;
  end if;

  return old;
end;
$function$
;

