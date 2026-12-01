-- db diff does not see a change in a function's settings, only in its body.
alter function public.dispatcher_edge_function() set search_path = '';

alter function public.edge_function() set search_path = '';
