-- One person, one WhatsApp contact and conversation, whichever form of their
-- number the account typed:
--
-- * An Argentine mobile typed without its 9 folds into the form with it
--   (whatsapp_number), where WhatsApp files their answers and statuses.
-- * A Brazilian mobile typed with the 9 that its WhatsApp ID goes without
--   keeps the typed form: the 9-less one, where WhatsApp's statuses and
--   answers landed, folds into it, and its contact records that ID, as
--   whatsapp-dispatcher now does from a send's answer.
--
-- The folded conversation's messages and memberships move to the kept one
-- (made when missing), and the folded contact's extra fills the kept one's.
-- A contact synced from the phone's address book stays as the phone has it.

create temporary table folds on commit drop as
select
  organization_id,
  organization_address,
  address as from_address,
  public.whatsapp_number(address) as to_address,
  false as records_id
from (
  select organization_id, organization_address, address
  from public.conversations
  where service = 'whatsapp' and address ~ '^54[123][0-9]{9}$'
  union
  select organization_id, organization_address, address
  from public.contacts_addresses
  where service = 'whatsapp'
    and address ~ '^54[123][0-9]{9}$'
    and not coalesce(extra ? 'synced', false)
) typed
union all
select
  c.organization_id,
  c.organization_address,
  w.address,
  c.address,
  true
from public.conversations c
join public.conversations w
  on w.organization_id = c.organization_id
  and w.organization_address = c.organization_address
  and w.service = 'whatsapp'
  and w.address = left(c.address, 4) || substr(c.address, 6)
where c.service = 'whatsapp'
  and c.address ~ '^55[0-9]{2}9[6-9][0-9]{7}$'
  and not exists (
    select 1 from public.messages m
    where m.conversation_id = c.id and m.sender_address is not null
  );

-- The kept conversation, where only the folded one exists.
insert into public.conversations (
  organization_id, service, organization_address, address, name, type, extra,
  created_at
)
select
  c.organization_id, c.service, c.organization_address, f.to_address, c.name,
  c.type, c.extra, c.created_at
from folds f
join public.conversations c
  on c.organization_id = f.organization_id
  and c.organization_address = f.organization_address
  and c.service = 'whatsapp'
  and c.address = f.from_address
on conflict (organization_id, organization_address, service, address)
do nothing;

create temporary table moves on commit drop as
select f.from_address, f.to_address, c.id as from_id, d.id as to_id
from folds f
join public.conversations c
  on c.organization_id = f.organization_id
  and c.organization_address = f.organization_address
  and c.service = 'whatsapp'
  and c.address = f.from_address
join public.conversations d
  on d.organization_id = f.organization_id
  and d.organization_address = f.organization_address
  and d.service = 'whatsapp'
  and d.address = f.to_address;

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
  conversation_address = m.to_address,
  sender_address = case
    when msg.sender_address = m.from_address then m.to_address
    else msg.sender_address
  end
from moves m
where msg.conversation_id = m.from_id;

alter table public.messages enable trigger preserve_addressing;

delete from public.conversations c
using moves m
where c.id = m.from_id;

-- The kept contact, made when missing. Its own keys stay, and the folded
-- one's fill the rest but its phone_number, the typed form; a Brazilian
-- contact records the ID WhatsApp names them by.
insert into public.contacts_addresses (
  organization_id, organization_address, service, address, extra, status,
  created_at
)
select
  f.organization_id,
  f.organization_address,
  'whatsapp',
  f.to_address,
  (coalesce(b.extra, '{}') - 'phone_number') || coalesce(k.extra, '{}') || case
    when f.records_id then jsonb_build_object('phone_number', f.from_address)
    else '{}'
  end,
  coalesce(k.status, b.status, 'active'),
  coalesce(k.created_at, b.created_at, now())
from folds f
left join public.contacts_addresses b
  on b.organization_id = f.organization_id
  and b.organization_address = f.organization_address
  and b.service = 'whatsapp'
  and b.address = f.from_address
left join public.contacts_addresses k
  on k.organization_id = f.organization_id
  and k.organization_address = f.organization_address
  and k.service = 'whatsapp'
  and k.address = f.to_address
where b.address is not null or f.records_id
on conflict (organization_id, organization_address, service, address)
do update set extra = excluded.extra;

delete from public.contacts_addresses b
using folds f
where b.organization_id = f.organization_id
  and b.organization_address = f.organization_address
  and b.service = 'whatsapp'
  and b.address = f.from_address;
