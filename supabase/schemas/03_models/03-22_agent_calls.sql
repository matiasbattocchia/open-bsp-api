-- The messages handed to the AI agent whose call hasn't reached it: call_agent
-- writes a row, and agent-client deletes it as it takes the message. One still
-- here a while later was lost on the way, and retry_agent_calls repeats it.
create table public.agent_calls (
  message_id uuid not null,
  -- pg_net's, of the last call.
  request_id bigint not null,
  called_at timestamp with time zone default now() not null,
  -- Calls made.
  attempts integer default 1 not null
);

alter table only public.agent_calls
add constraint agent_calls_pkey
primary key (message_id);

-- Default privileges for postgres-created tables only grant the owner:
-- agent-client takes its calls with the service role.
grant select, delete on table public.agent_calls to service_role;
