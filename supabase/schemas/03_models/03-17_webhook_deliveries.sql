-- A change waiting to be POSTed to a webhook: the queue that
-- capture_webhook_deliveries fills and deliver_webhooks drains. A row has one
-- waiting delivery per webhook; its later changes replace the data.
create table public.webhook_deliveries (
  id uuid default gen_random_uuid() not null,
  webhook_id uuid not null,
  organization_id uuid not null,
  entity public.webhook_table not null,
  -- The changed row's primary key, which gathers its changes in one delivery.
  row_key jsonb not null,
  action public.webhook_operation not null,
  -- The row after its latest change.
  data jsonb not null,
  -- The `id` the endpoint gets, new with each change: a retry repeats it,
  -- newer data comes with another.
  event_id uuid default gen_random_uuid() not null,
  -- When the change came; it is given up 12 hours later.
  armed_at timestamp with time zone default now() not null,
  -- When it is next tried: at once, after a failure's backoff, or when the
  -- claim of a batch that never finished runs out.
  due_at timestamp with time zone default now() not null,
  -- The claim of the batch it is out in, which the deliverer's results name:
  -- the late results of a claim that ran out change nothing.
  claimed_at timestamp with time zone,
  -- Failed tries.
  attempts integer default 0 not null,
  last_error text,
  -- Kept 7 days for the owners to read, then deleted.
  given_up_at timestamp with time zone
);

alter table only public.webhook_deliveries
add constraint webhook_deliveries_pkey
primary key (id);

alter table only public.webhook_deliveries
add constraint webhook_deliveries_webhook_id_fkey
foreign key (webhook_id)
references public.webhooks(id)
on delete cascade;

-- What a change replaces the data of: the row's waiting delivery.
create unique index webhook_deliveries_waiting_key
on public.webhook_deliveries
using btree (webhook_id, entity, row_key)
where given_up_at is null;

-- deliver_webhooks: what is due for each webhook, and whether it has a batch
-- out.
create index webhook_deliveries_due_idx
on public.webhook_deliveries
using btree (webhook_id, due_at)
where given_up_at is null;

-- The deliverer reads its batch by the claim.
create index webhook_deliveries_claimed_at_idx
on public.webhook_deliveries
using btree (claimed_at)
where claimed_at is not null;
