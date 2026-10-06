-- Stand-ins for what a Supabase database already has, so 001_signal_hub.sql
-- and rls-check.sql can run on a plain PostgreSQL in CI.
create role anon nologin;
create role authenticated nologin;
create schema cron;
create table cron.job (jobname text primary key, schedule text, command text);
create function cron.schedule(job_name text, schedule text, command text) returns bigint
  language sql as $$
    insert into cron.job values (job_name, schedule, command)
      on conflict (jobname) do update set schedule = excluded.schedule, command = excluded.command;
    select 1::bigint
  $$;
create function cron.unschedule(job_name text) returns boolean
  language sql as $$ delete from cron.job where jobname = job_name; select true $$;
