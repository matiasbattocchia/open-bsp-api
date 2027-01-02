-- Pro has the same AI credits as Free, $1 once: the dollar granted when the
-- organization is created, on its first plan. Moving to Pro grants nothing.
-- A new database has no plans yet: its seed brings them all.
insert into billing.plans_products (plan_id, product_id, interval, included, unit_price)
select p.id, c.id, 'lifetime', 1.00, null
from billing.plans p
join billing.products c on c.id = 'ai_credits'
where p.id = 'pro'
on conflict do nothing;
