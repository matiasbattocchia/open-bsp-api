-- The accounts' tokens, copied into the vault. They stay in extra until the
-- code that reads them there is gone, and set_tokens keeps the vault in step
-- with what that code writes meanwhile. Nothing about the accounts changed:
-- no webhook delivery is queued, and updated_at stays.
alter table public.organizations_addresses
  disable trigger capture_webhook_updates,
  disable trigger set_updated_at;

update public.organizations_addresses
set vault = jsonb_strip_nulls(jsonb_build_object(
  'access_token', extra -> 'access_token',
  'refresh_token', extra -> 'refresh_token'
))
where extra ? 'access_token' or extra ? 'refresh_token';

alter table public.organizations_addresses
  enable trigger capture_webhook_updates,
  enable trigger set_updated_at;
