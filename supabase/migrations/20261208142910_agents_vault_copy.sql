-- The agents' and organizations' secrets, copied into the vault. They stay in
-- extra until the code that reads them there is gone, and set_secrets keeps
-- the vault in step with what that code writes meanwhile. An agent's tools
-- labeled alike, which agent-client took for one server, get labels of their
-- own first ("Label 2"), so each keeps its secrets and both servers answer.
-- updated_at stays.
alter table public.agents disable trigger set_updated_at;
alter table public.organizations disable trigger set_updated_at;

do $$
declare
  agent record;
  tools jsonb;
  tool jsonb;
  seen text[];
  label text;
  n int;
  secrets jsonb;
  held jsonb;
begin
  for agent in
    select id, extra
    from public.agents
    where jsonb_typeof(extra) = 'object'
      and (
        coalesce(extra ->> 'api_key', '') <> ''
        or jsonb_typeof(extra -> 'tools') = 'array'
      )
  loop
    tools := '[]';
    seen := '{}';
    held := '{}';

    if coalesce(agent.extra ->> 'api_key', '') <> '' then
      held := jsonb_build_object('api_key', agent.extra -> 'api_key');
    end if;

    for tool in
      select t from jsonb_array_elements(
        case
          when jsonb_typeof(agent.extra -> 'tools') = 'array' then agent.extra -> 'tools'
          else '[]'
        end
      ) t
    loop
      label := tool ->> 'label';

      if coalesce(label, '') <> '' then
        n := 1;
        while public.tool_label_key(
          case when n = 1 then label else label || ' ' || n end
        ) = any(seen) loop
          n := n + 1;
        end loop;

        if n > 1 then
          label := label || ' ' || n;
          tool := jsonb_set(tool, '{label}', to_jsonb(label));
        end if;

        seen := seen || public.tool_label_key(label);

        secrets := jsonb_strip_nulls(jsonb_build_object(
          'headers', (
            select jsonb_object_agg(key, value)
            from jsonb_each(
              case
                when jsonb_typeof(tool #> '{config,headers}') = 'object'
                then tool #> '{config,headers}'
                else '{}'
              end
            )
            where jsonb_typeof(value) = 'string' and value #>> '{}' <> ''
          ),
          'password', case
            when jsonb_typeof(tool #> '{config,password}') = 'string'
              and tool #>> '{config,password}' <> ''
            then tool #> '{config,password}'
          end,
          'token', case
            when jsonb_typeof(tool #> '{config,token}') = 'string'
              and tool #>> '{config,token}' <> ''
            then tool #> '{config,token}'
          end
        ));

        if secrets <> '{}' then
          held := jsonb_set(
            held,
            '{tools}',
            coalesce(held -> 'tools', '{}') || jsonb_build_object(label, secrets)
          );
        end if;
      end if;

      tools := tools || jsonb_build_array(tool);
    end loop;

    if held <> '{}' or tools is distinct from coalesce(agent.extra -> 'tools', '[]') then
      update public.agents
      set
        extra = case
          when agent.extra ? 'tools' then jsonb_set(agent.extra, '{tools}', tools)
          else agent.extra
        end,
        vault = nullif(held, '{}')
      where id = agent.id;
    end if;
  end loop;
end;
$$;

update public.organizations
set vault = jsonb_build_object(
  'media_preprocessing',
  jsonb_build_object('api_key', extra #> '{media_preprocessing,api_key}')
)
where jsonb_typeof(extra #> '{media_preprocessing,api_key}') = 'string'
  and extra #>> '{media_preprocessing,api_key}' <> '';

alter table public.agents enable trigger set_updated_at;
alter table public.organizations enable trigger set_updated_at;
