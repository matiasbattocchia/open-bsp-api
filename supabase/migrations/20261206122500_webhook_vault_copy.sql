-- Each webhook's secrets go to its vault; the columns keep their copies.
-- Not an owner's change: updated_at stays.
alter table public.webhooks disable trigger set_updated_at;

update public.webhooks
set vault = jsonb_strip_nulls(jsonb_build_object(
  'token', token,
  'signing_secret', signing_secret,
  'previous_signing_secret', previous_signing_secret
));

alter table public.webhooks enable trigger set_updated_at;
