-- The agents' and organizations' secrets leave extra, which every member of
-- the organization reads; the vault holds them (20261208142910). updated_at
-- stays. extra is written as a merge-patch (set_extra): null removes a key,
-- and an array is written whole.
alter table public.agents disable trigger set_updated_at;
alter table public.organizations disable trigger set_updated_at;

update public.agents
set extra = jsonb_build_object('api_key', null) || case
  when jsonb_typeof(extra -> 'tools') = 'array' then jsonb_build_object(
    'tools',
    (
      select coalesce(
        jsonb_agg(
          case
            when jsonb_typeof(t -> 'config') = 'object' then jsonb_set(
              t,
              '{config}',
              (t -> 'config') - 'headers' - 'password' - 'token'
            )
            else t
          end
          order by n
        ),
        '[]'
      )
      from jsonb_array_elements(extra -> 'tools') with ordinality as e (t, n)
    )
  )
  else '{}'
end
where extra ? 'api_key'
  or jsonb_path_exists(
    extra,
    '$.tools[*].config ? (exists(@.headers) || exists(@.password) || exists(@.token))'
  );

update public.organizations
set extra = '{"media_preprocessing": {"api_key": null}}'
where extra -> 'media_preprocessing' ? 'api_key';

alter table public.agents enable trigger set_updated_at;
alter table public.organizations enable trigger set_updated_at;
