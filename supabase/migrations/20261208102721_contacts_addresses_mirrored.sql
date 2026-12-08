-- contacts_addresses mirrors the services' address books: the webhooks and
-- syncs write it with the service role, members (API keys too) only read it.
-- Their insert, update and delete policies go, and with them the trigger that
-- reformatted a number a member typed.

drop trigger if exists "handle_new_contact_address" on "public"."contacts_addresses";

drop policy "members can delete non-synced contacts addresses" on "public"."contacts_addresses";

drop policy "members can insert contacts addresses" on "public"."contacts_addresses";

drop policy "members can update non-synced contacts addresses" on "public"."contacts_addresses";

drop function if exists "public"."before_insert_on_contacts_addresses"();
