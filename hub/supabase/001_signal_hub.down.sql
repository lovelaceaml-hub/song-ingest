-- Rollback for 001_signal_hub.sql (run in the SQL editor only if the
-- cloud Signal hub is abandoned; it deletes every queued row).
select cron.unschedule('signal_hub_inbox_cleanup');
select cron.unschedule('signal_hub_outbox_cleanup');
drop schema if exists signal_hub cascade;
drop role if exists signal_hub_vm;
drop role if exists signal_hub_mac;
