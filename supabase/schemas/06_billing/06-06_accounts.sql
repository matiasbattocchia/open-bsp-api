-- Who pays: what an invoice is made out to. Organizations share one through
-- billing.subscriptions.account_id; billing.account_for gives an organization
-- its own when it moves to a paid plan. The owners of an organization that
-- uses it edit its details (06-20).
create table billing.accounts (
  id uuid default gen_random_uuid() not null,
  name text not null,
  -- Where invoices go.
  email text,
  tax_id text,
  -- ISO 3166-1 alpha-2.
  country text,
  created_at timestamp with time zone default now() not null,
  updated_at timestamp with time zone default now() not null
);

alter table only billing.accounts
add constraint accounts_pkey
primary key (id);

alter table only billing.accounts
add constraint accounts_country_check
check (country ~ '^[A-Z]{2}$');

create trigger set_updated_at
before update
on billing.accounts
for each row
execute function public.moddatetime('updated_at');
