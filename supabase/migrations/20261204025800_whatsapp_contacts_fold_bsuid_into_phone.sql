-- One person, one WhatsApp contact: a contact filed under a BSUID whose
-- phone-number contact already records that BSUID folds into the phone-number
-- one, where whatsapp-webhook's addressBook files that person from now on.
-- Its conversation's messages and memberships move to the phone-number
-- conversation (made when missing), and what only it knew fills the
-- phone-number contact's extra.

create temporary table split on commit drop as
select distinct on (b.organization_id, b.organization_address, b.address)
  b.organization_id,
  b.organization_address,
  b.address as bsuid,
  p.address as phone,
  b.extra as bsuid_extra
from public.contacts_addresses b
join public.contacts_addresses p
  on p.organization_id = b.organization_id
  and p.organization_address = b.organization_address
  and p.service = 'whatsapp'
  and p.address <> b.address
  and p.extra->>'bsuid' = b.address
where b.service = 'whatsapp'
  and b.address ~ '^[A-Z]{2}\.'
order by b.organization_id, b.organization_address, b.address, p.address;

-- The phone-number conversation, where only the BSUID one exists.
insert into public.conversations (
  organization_id, service, organization_address, address, name, type, extra,
  created_at
)
select
  c.organization_id, c.service, c.organization_address, s.phone, c.name,
  c.type, c.extra, c.created_at
from split s
join public.conversations c
  on c.organization_id = s.organization_id
  and c.organization_address = s.organization_address
  and c.service = 'whatsapp'
  and c.address = s.bsuid
on conflict (organization_id, organization_address, service, address)
do nothing;

create temporary table moves on commit drop as
select s.bsuid, s.phone, c.id as from_id, d.id as to_id
from split s
join public.conversations c
  on c.organization_id = s.organization_id
  and c.organization_address = s.organization_address
  and c.service = 'whatsapp'
  and c.address = s.bsuid
join public.conversations d
  on d.organization_id = s.organization_id
  and d.organization_address = s.organization_address
  and d.service = 'whatsapp'
  and d.address = s.phone;

insert into public.conversations_agents (
  organization_id, service, organization_address, conversation_id, agent_id,
  extra, created_at
)
select
  a.organization_id, a.service, a.organization_address, m.to_id, a.agent_id,
  a.extra, a.created_at
from moves m
join public.conversations_agents a on a.conversation_id = m.from_id
on conflict (conversation_id, agent_id) do nothing;

-- A message's addressing is fixed once written (preserve_addressing): this
-- move is the one rewrite.
alter table public.messages disable trigger preserve_addressing;

update public.messages msg
set
  conversation_id = m.to_id,
  conversation_address = m.phone,
  sender_address = case
    when msg.sender_address = m.bsuid then m.phone
    else msg.sender_address
  end
from moves m
where msg.conversation_id = m.from_id;

alter table public.messages enable trigger preserve_addressing;

delete from public.conversations c
using moves m
where c.id = m.from_id;

-- extra merges (merge_update): the phone-number contact's own keys stay.
update public.contacts_addresses p
set extra = coalesce(s.bsuid_extra, '{}') || coalesce(p.extra, '{}')
from split s
where p.organization_id = s.organization_id
  and p.organization_address = s.organization_address
  and p.service = 'whatsapp'
  and p.address = s.phone;

delete from public.contacts_addresses b
using split s
where b.organization_id = s.organization_id
  and b.organization_address = s.organization_address
  and b.service = 'whatsapp'
  and b.address = s.bsuid;
