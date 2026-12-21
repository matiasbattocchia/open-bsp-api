-- Hand-written: data only. Agents leave the temperature to each provider's
-- default, so the ones stored go. extra merges on update (merge_update, RFC
-- 7396): a key is removed by patching it to null.
update public.agents
set extra = '{"temperature": null}'::jsonb
where extra ? 'temperature';
