-- The accounts' tokens leave extra, which every member of the organization
-- reads; the vault holds them (20261206114700). Nothing about the accounts
-- changed: no webhook delivery is queued, and updated_at stays. extra is
-- written as a merge-patch (set_extra), so null removes a key.
alter table public.organizations_addresses
  disable trigger capture_webhook_updates,
  disable trigger set_updated_at;

update public.organizations_addresses
set extra = '{"access_token": null, "refresh_token": null}'
where extra ?| array['access_token', 'refresh_token'];

alter table public.organizations_addresses
  enable trigger capture_webhook_updates,
  enable trigger set_updated_at;
