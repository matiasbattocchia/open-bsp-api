-- Hand-written: the pg_cron job can't finish its build (the platform's
-- two-minute statement timeout applies to its sessions too), and once the
-- invalid index it left is dropped it would start another every minute.
select cron.unschedule(jobid)
from cron.job
where jobname = 'build-messages-org-updated-at-idx';
