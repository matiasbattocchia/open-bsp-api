alter table public.contacts_addresses enable row level security;

-- A contact row is an entry in one connection's address book, as the service
-- tells it: the webhooks and syncs write it, with the service role, members
-- read it, and admins ask for a contact's erasure by deleting it: an erased
-- contact is gone to the members, like a deleted account, while reap_data
-- removes what was said with them.
-- Reading applies the ACCOUNT rule via get_visible_addresses():
-- shared inboxes (ownerless accounts) are org-wide, a personal connection's
-- contacts belong to its owner — same rule the account's conversations follow.
-- The org filter is redundant with the visibility set but kept for symmetry
-- with the other policies (and as belt-and-braces, see 04-02).

create policy "members can read visible contacts addresses"
on public.contacts_addresses
for select
to authenticated, anon
using (
  organization_id = any (array(
    select private.get_authorized_orgs('member')
  ))
  and (organization_id, service, organization_address) in (
    select v.organization_id, v.service, v.address
    from private.get_visible_addresses() v
  )
  and deleted_at is null
);

-- An admin asks for a contact's erasure by deleting their row: it is marked,
-- not deleted (mark_deleted), and reap_data removes what was said with them.
create policy "admins can erase visible contacts addresses"
on public.contacts_addresses
for delete
to authenticated, anon
using (
  organization_id = any (array(
    select private.get_authorized_orgs('admin')
  ))
  and (organization_id, service, organization_address) in (
    select v.organization_id, v.service, v.address
    from private.get_visible_addresses() v
  )
);
