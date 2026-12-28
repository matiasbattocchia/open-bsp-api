-- The messages that deletes with no chat are of, by their external ids
-- (`tgd.<account>.<chat>.<number>`). Telegram numbers an account's messages
-- through its direct chats and basic groups, and says a delete there by the
-- number alone. A channel or supergroup numbers its own, and its deletes name it.
--
-- Its conditions are those of messages_telegram_number_idx: without the index it
-- reads every message of the account.
create function public.telegram_messages_numbered(
  organization_id uuid,
  organization_address text,
  numbers text[]
) returns setof text
language sql
stable
set search_path to ''
as $$
  select m.external_id
  from public.messages m
  where m.organization_id = telegram_messages_numbered.organization_id
    and m.organization_address = telegram_messages_numbered.organization_address
    and m.service = 'telegram'
    and m.conversation_address !~ '^-100\d{10}'
    and split_part(m.external_id, '.', 4) = any(numbers)
$$;

-- generic-webhook asks with the service role. A function is born executable by
-- every API role.
revoke execute on function public.telegram_messages_numbered(uuid, text, text[]) from public, anon, authenticated;
