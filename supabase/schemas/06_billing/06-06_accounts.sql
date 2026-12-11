-- Who pays: what an invoice is made out to. Organizations share one through
-- billing.subscriptions.account_id; billing.account_for gives a paying
-- organization its own, named after it, when it has none.
create table billing.accounts (
  id uuid default gen_random_uuid() not null,
  name text not null,
  -- Where invoices go.
  email text,
  tax_id text,
  -- Postal address, as printed on an invoice.
  address text,
  created_at timestamp with time zone default now() not null,
  updated_at timestamp with time zone default now() not null
);

alter table only billing.accounts
add constraint accounts_pkey
primary key (id);

create trigger set_updated_at
before update
on billing.accounts
for each row
execute function public.moddatetime('updated_at');
