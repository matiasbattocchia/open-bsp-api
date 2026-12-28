-- On its own: the value cannot be used in the transaction that adds it.
alter type public.service add value if not exists 'telegram';
