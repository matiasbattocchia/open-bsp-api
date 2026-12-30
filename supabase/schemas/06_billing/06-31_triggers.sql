-- Initialize subscription on organization creation
create trigger initialize_billing_subscription
after insert
on public.organizations
for each row
execute function billing.initialize_subscription();

-- Check billing limit before message insert
-- Named to sort before "handle_new_message" (alphabetical trigger execution)
--
-- Only sendable rows are capped — the same three facts queue_dispatches
-- queues by (account-authored, pending, not record-only). Inbound is what the org's CONTACTS sent: blocking it loses
-- data and 500s the shared Meta webhook, so it never trips the cap (usage
-- still counts it). The status conditions also exempt receipt merges and
-- history/echo imports, which carry an explicit final status.
create trigger check_billing_message_limit
before insert
on public.messages
for each row
when (
  new.sender_address is null
  and (new.status ->> 'pending') is not null
  and new.content ->> 'internal' is null
)
execute function billing.check_product_limit();

-- Update message usage after insert (only recent, excludes history sync)
create trigger update_billing_message_usage
after insert
on public.messages
for each row
when (new.timestamp >= now() - interval '10 seconds')
execute function billing.update_product_usage();

-- Update message usage after delete (always, to keep counters accurate)
create trigger update_billing_message_usage_on_delete
after delete
on public.messages
for each row
execute function billing.update_product_usage();

-- Check billing limit before conversation insert
create trigger check_billing_conversation_limit
before insert
on public.conversations
for each row
execute function billing.check_product_limit();

-- Update conversation usage after insert or delete, at commit. Conversations
-- are created by the message insert trigger, mid-statement: counted there, a
-- batch would hold the organization's usage rows until it ends, and a
-- concurrent batch creating one of the same conversations deadlocks with it
-- (one counter row for every conversation, so key order can't help). At
-- commit every row lock is already taken. No plan caps conversations; a cap
-- would see the count as of the transaction's start.
create constraint trigger update_billing_conversation_usage
after insert or delete
on public.conversations
deferrable initially deferred
for each row
execute function billing.update_product_usage();

-- Check billing limit before storage upload
create trigger check_billing_storage_limit
before insert
on storage.objects
for each row
execute function billing.check_storage_limit();

-- Update storage usage after upload or delete
create trigger update_billing_storage_usage
after insert or delete
on storage.objects
for each row
execute function billing.update_storage_usage();

-- Track connected accounts (and check the cap for new ones)
create trigger update_billing_account_usage
after insert or update of status, issue or delete
on public.organizations_addresses
for each row
execute function billing.update_account_usage();

-- Track agents: members and AI agents
create trigger update_billing_agent_usage
after insert or update of deleted_at or delete
on public.agents
for each row
execute function billing.update_agent_usage();

-- Skip ledger insert if product doesn't exist (no billing)
-- Named "a_guard" to sort before "update_billing" (alphabetical trigger execution)
create trigger a_guard_billing_ledger_product
before insert
on billing.ledger
for each row
execute function billing.guard_ledger_insert();

-- Update usage after ledger entry
create trigger update_billing_ledger_usage
after insert
on billing.ledger
for each row
execute function billing.process_ledger_entry();

-- Record quota crossings as usage moves. Day rows are never what a tier caps.
create trigger track_billing_quota_alerts
after insert or update of quantity
on billing.usage
for each row
when (new.interval <> 'day')
execute function billing.track_quota_alerts();

-- New caps: the alerts about the old ones go.
create trigger clear_billing_quota_alerts
after update of tier_id, plan_id
on billing.subscriptions
for each row
when (
  old.tier_id is distinct from new.tier_id
  or old.plan_id is distinct from new.plan_id
)
execute function billing.clear_quota_alerts();

-- A new alert is an email to the organization's members.
create trigger notify_billing_alert
after insert
on billing.alerts
for each row
execute function public.edge_function('/notifications', 'post');

-- A notice about an unpaid invoice is an email to the organization's owners.
create trigger notify_billing_invoice
after insert
on billing.invoices_notices
for each row
execute function public.edge_function('/notifications', 'post');

-- A payment that succeeds may settle its invoice.
create trigger settle_billing_invoice
after insert or update of status, amount
on billing.payments
for each row
when (new.status = 'succeeded')
execute function billing.settle_invoice();

-- The invoices still unpaid follow their organization's discounts.
create trigger refresh_billing_discounts
after insert or update or delete
on billing.discounts
for each row
execute function billing.refresh_discounts();
