-- What a plan includes of a product, and what it charges past that.
create table billing.plans_products (
  plan_id text not null,
  product_id text not null,
  -- The usage row the included amount is measured against: a month's count,
  -- or the running total of a gauge.
  interval text not null,
  included numeric,
  -- Price of a unit past the included amount, null where nothing extra is
  -- sold. A counter's is per unit used in the month (a message); a gauge's,
  -- per unit kept, a month, on the month's average of its daily levels (a GB
  -- of storage).
  unit_price numeric,
  created_at timestamp with time zone default now() not null,
  updated_at timestamp with time zone default now() not null
);

alter table only billing.plans_products
add constraint plans_products_pkey
primary key (plan_id, product_id);

alter table only billing.plans_products
add constraint plans_products_plan_id_fkey
foreign key (plan_id)
references billing.plans(id)
on delete cascade;

alter table only billing.plans_products
add constraint plans_products_product_id_fkey
foreign key (product_id)
references billing.products(id)
on delete cascade;

alter table only billing.plans_products
add constraint plans_products_interval_check
check (interval in ('month', 'lifetime'));

create trigger set_updated_at
before update
on billing.plans_products
for each row
execute function public.moddatetime('updated_at');
