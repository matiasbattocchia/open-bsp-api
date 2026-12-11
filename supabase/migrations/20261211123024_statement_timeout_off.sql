-- Hand-written: lifts the deploy's two-minute statement timeout for the
-- migrations after it, which run on the same connection. A concurrent index
-- build over every message outlasts it, and a concurrent statement cannot
-- share its file with this one: the deploy sends a file's statements as one
-- pipeline, where only the first may run concurrently.
set statement_timeout = 0;
