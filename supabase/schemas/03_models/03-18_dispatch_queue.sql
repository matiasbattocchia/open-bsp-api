-- The sends waiting to go out: a row per armed outgoing message, from when
-- it is armed until its service has it or it fails. Every second
-- dispatch_messages claims each account's due rows, up to the account's
-- per-second rate, and hands each service's claim to its dispatcher, which
-- reports to finish_dispatches.
--
-- Its own table rather than columns on messages: an update there fires the
-- webhooks and realtime, and a queue updates often.
create table public.dispatch_queue (
  message_id uuid not null,
  organization_id uuid not null,
  service public.service not null,
  organization_address text not null,
  -- Fixed when queued (see dispatch_priority_of).
  priority public.dispatch_priority not null,
  -- When it was first due: a scheduled message's timestamp, a rescheduled
  -- one's `status.rescheduled`, else when it was armed. One not sent 12 hours
  -- later fails.
  armed_at timestamp with time zone not null,
  -- When it goes: armed_at, then a retry's or a deferral's time. While
  -- claimed, when the claim lapses and it is due again.
  due_at timestamp with time zone not null,
  -- The sweep run whose batch holds it.
  claimed_at timestamp with time zone,
  -- Tries that failed. A deferral (the service asked to wait, or a message
  -- before it in the batch failed) is not one.
  attempts integer default 0 not null,
  last_error text
);

alter table only public.dispatch_queue
add constraint dispatch_queue_pkey
primary key (message_id);

alter table only public.dispatch_queue
add constraint dispatch_queue_message_id_fkey
foreign key (message_id)
references public.messages(id)
on delete cascade;

-- An account's line, in the order it goes.
create index dispatch_queue_account_idx
on public.dispatch_queue
using btree (organization_id, service, organization_address, priority, due_at);

-- The batches out: a dispatcher reads its batch by run, and an account with
-- one out isn't claimed again.
create index dispatch_queue_claimed_at_idx
on public.dispatch_queue
using btree (claimed_at)
where claimed_at is not null;
