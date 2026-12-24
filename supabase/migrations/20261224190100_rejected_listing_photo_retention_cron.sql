-- Daily, ten minutes before storage-cleanup-queue. Files go in the next day's
-- queue run (entries wait at least 2 hours). Safe to re-run.
select cron.schedule('rejected-photos-90d', '10 1 * * *', $j$select ops.clear_old_rejected_photos()$j$);
