alter table public.messages enable row level security;

-- Note: members never edit a message, and delete only a scheduled one (below).

create policy "members can read their orgs messages"
on public.messages
for select
to authenticated, anon
using (
  organization_id = any (array(
    select private.get_authorized_orgs('member')
  ))
  -- Account rule, minus the restricted set; or
  -- participation. All three subqueries are InitPlans (evaluated once, then
  -- hash-probed per row). See 04-02_visibility_helpers.sql.
  and (
    (
      (organization_id, service, organization_address) in (
        select v.organization_id, v.service, v.address
        from private.get_visible_addresses() v
      )
      and conversation_id not in (select private.get_restricted_conversations())
    )
    or conversation_id in (select private.get_participant_conversations())
  )
);

-- conversation_id is filled by before_insert_on_messages when missing; RLS
-- WITH CHECK runs after BEFORE triggers, so the visibility check sees it.
create policy "members can create their orgs messages"
on public.messages
for insert
to authenticated, anon
with check (
  organization_id = any (array(
    select private.get_authorized_orgs('member')
  ))
  -- Account rule, minus the restricted set; or
  -- participation. All three subqueries are InitPlans (evaluated once, then
  -- hash-probed per row). See 04-02_visibility_helpers.sql.
  and (
    (
      (organization_id, service, organization_address) in (
        select v.organization_id, v.service, v.address
        from private.get_visible_addresses() v
      )
      and conversation_id not in (select private.get_restricted_conversations())
    )
    or conversation_id in (select private.get_participant_conversations())
  )
);

-- Cancelling a scheduled message is deleting it before its time: one the
-- account wrote (sender_address null) whose timestamp is still ahead, so no
-- dispatcher has taken it; its dispatch_queue row goes with it. Changing one
-- is cancelling it and writing it again. A post not published yet is
-- cancelled with its publication (05-03), never alone.
create policy "members can delete their orgs scheduled messages"
on public.messages
for delete
to authenticated, anon
using (
  organization_id = any (array(
    select private.get_authorized_orgs('member')
  ))
  and sender_address is null
  and timestamp > now()
  and conversation_id not in (
    select c.id
    from public.conversations c
    where c.type = 'publication' and c.external_id is null
  )
  -- The same visibility as reading it.
  and (
    (
      (organization_id, service, organization_address) in (
        select v.organization_id, v.service, v.address
        from private.get_visible_addresses() v
      )
      and conversation_id not in (select private.get_restricted_conversations())
    )
    or conversation_id in (select private.get_participant_conversations())
  )
);
