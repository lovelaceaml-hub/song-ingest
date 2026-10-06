-- =================================================================
-- signal_hub: the queue between the cloud Signal hub (VM) and the Mac
-- (P2-A-signal section 2.3). Supabase project lv-preaching.
--
-- ADDITIVE ONLY: one new schema, three new tables, two new login roles,
-- two pg_cron jobs. Nothing existing is altered.
--
-- The schema is NOT added to the Data API's exposed schemas, and anon /
-- authenticated get nothing, so it is reachable only by a direct Postgres
-- login as one of the two roles below:
--   signal_hub_vm   the VM (hub/lib/supabase.js)
--   signal_hub_mac  the Mac (My Memo companion, signal-mirror agent)
-- The roles are created WITHOUT a password, so nobody can log in as them
-- until Anthony sets one in the SQL editor (X5-ANTHONY-STEPS.md):
--   alter role signal_hub_vm  with password '<generated on the VM>';
--   alter role signal_hub_mac with password '<generated on the Mac>';
--
-- Contract (shared with lane X4, my-memo-automation):
--   inbox       VM inserts; Mac reads rows for consumer 'my-memo' and sets acked_at
--               AFTER handling. unique (consumer, msg_key).
--   outbox      Mac inserts (requested_by 'my-memo', target_kind 'my_memo_group' |
--               'note_to_self', dedupe_key = job id plus attempt); VM claims
--               pending rows, sends, sets status 'sent' + sent_at or 'error' + error.
--               A row interrupted mid-send is marked error, never resent.
--   mirror_jobs VM inserts ('apple_note' | 'apple_calendar'); Mac performs them and
--               sets done_at, result, attempts.
-- Cleanup (pg_cron): acked inbox rows after 14 days, shadow rows after 7, sent or
-- failed outbox rows and done mirror jobs after 30.
-- =================================================================

create schema if not exists signal_hub;
comment on schema signal_hub is 'Signal hub queue between the cloud VM and the Mac (P2-A-signal). Not exposed through the Data API.';
revoke all on schema signal_hub from public, anon, authenticated;

do $roles$
begin
  if not exists (select 1 from pg_roles where rolname = 'signal_hub_vm') then
    create role signal_hub_vm with login noinherit nocreatedb nocreaterole noreplication connection limit 4;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'signal_hub_mac') then
    create role signal_hub_mac with login noinherit nocreatedb nocreaterole noreplication connection limit 4;
  end if;
end
$roles$;

comment on role signal_hub_vm is 'Signal hub VM: insert inbox, claim and update outbox, insert mirror_jobs.';
comment on role signal_hub_mac is 'Mac: read and ack my-memo inbox rows, insert outbox rows, perform mirror_jobs.';
alter role signal_hub_vm set search_path = signal_hub;
alter role signal_hub_mac set search_path = signal_hub;
alter role signal_hub_vm set statement_timeout = '15s';
alter role signal_hub_mac set statement_timeout = '15s';

-- ---------- tables ----------

create table if not exists signal_hub.inbox (
  id          bigint generated always as identity primary key,
  consumer    text not null check (consumer ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  msg_key     text not null check (length(msg_key) between 1 and 200),
  envelope    jsonb not null,
  msg_ts      bigint,
  received_at timestamptz not null default now(),
  acked_at    timestamptz,
  unique (consumer, msg_key)
);
create index if not exists inbox_unacked_idx on signal_hub.inbox (consumer, id) where acked_at is null;
create index if not exists inbox_acked_at_idx on signal_hub.inbox (acked_at) where acked_at is not null;

create table if not exists signal_hub.outbox (
  id           bigint generated always as identity primary key,
  requested_by text not null check (requested_by ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  target_kind  text not null check (target_kind in ('my_memo_group', 'note_to_self')),
  body         text not null check (length(body) between 1 and 4000),
  dedupe_key   text not null unique check (length(dedupe_key) between 1 and 200),
  created_at   timestamptz not null default now(),
  sent_at      timestamptz,
  status       text not null default 'pending' check (status in ('pending', 'sending', 'sent', 'error')),
  error        text check (error is null or length(error) <= 500)
);
create index if not exists outbox_pending_idx on signal_hub.outbox (id) where status = 'pending';
create index if not exists outbox_created_at_idx on signal_hub.outbox (created_at);

create table if not exists signal_hub.mirror_jobs (
  id         bigint generated always as identity primary key,
  kind       text not null check (kind in ('apple_note', 'apple_calendar')),
  payload    jsonb not null,
  dedupe_key text not null unique check (length(dedupe_key) between 1 and 200),
  created_at timestamptz not null default now(),
  done_at    timestamptz,
  result     jsonb,
  attempts   integer not null default 0 check (attempts >= 0)
);
create index if not exists mirror_jobs_pending_idx on signal_hub.mirror_jobs (id) where done_at is null;
create index if not exists mirror_jobs_done_at_idx on signal_hub.mirror_jobs (done_at) where done_at is not null;

revoke all on all tables in schema signal_hub from public, anon, authenticated;

-- ---------- privileges (column level where a role may write) ----------

grant usage on schema signal_hub to signal_hub_vm, signal_hub_mac;

grant insert (consumer, msg_key, envelope, msg_ts) on signal_hub.inbox to signal_hub_vm;
grant select on signal_hub.outbox to signal_hub_vm;
grant update (status, sent_at, error) on signal_hub.outbox to signal_hub_vm;
grant select on signal_hub.mirror_jobs to signal_hub_vm;
grant insert (kind, payload, dedupe_key) on signal_hub.mirror_jobs to signal_hub_vm;

grant select on signal_hub.inbox to signal_hub_mac;
grant update (acked_at) on signal_hub.inbox to signal_hub_mac;
grant select on signal_hub.outbox to signal_hub_mac;
grant insert (requested_by, target_kind, body, dedupe_key) on signal_hub.outbox to signal_hub_mac;
grant select on signal_hub.mirror_jobs to signal_hub_mac;
grant update (done_at, result, attempts) on signal_hub.mirror_jobs to signal_hub_mac;

-- ---------- row level security ----------

alter table signal_hub.inbox enable row level security;
alter table signal_hub.outbox enable row level security;
alter table signal_hub.mirror_jobs enable row level security;

drop policy if exists inbox_vm_insert on signal_hub.inbox;
create policy inbox_vm_insert on signal_hub.inbox for insert to signal_hub_vm
  with check (acked_at is null);
drop policy if exists inbox_mac_select on signal_hub.inbox;
create policy inbox_mac_select on signal_hub.inbox for select to signal_hub_mac
  using (consumer = 'my-memo');
drop policy if exists inbox_mac_ack on signal_hub.inbox;
create policy inbox_mac_ack on signal_hub.inbox for update to signal_hub_mac
  using (consumer = 'my-memo') with check (consumer = 'my-memo');

drop policy if exists outbox_vm_select on signal_hub.outbox;
create policy outbox_vm_select on signal_hub.outbox for select to signal_hub_vm using (true);
drop policy if exists outbox_vm_update on signal_hub.outbox;
create policy outbox_vm_update on signal_hub.outbox for update to signal_hub_vm using (true) with check (true);
drop policy if exists outbox_mac_insert on signal_hub.outbox;
create policy outbox_mac_insert on signal_hub.outbox for insert to signal_hub_mac
  with check (requested_by = 'my-memo' and status = 'pending' and sent_at is null and error is null);
drop policy if exists outbox_mac_select on signal_hub.outbox;
create policy outbox_mac_select on signal_hub.outbox for select to signal_hub_mac
  using (requested_by = 'my-memo');

drop policy if exists mirror_vm_insert on signal_hub.mirror_jobs;
create policy mirror_vm_insert on signal_hub.mirror_jobs for insert to signal_hub_vm
  with check (done_at is null and result is null and attempts = 0);
drop policy if exists mirror_vm_select on signal_hub.mirror_jobs;
create policy mirror_vm_select on signal_hub.mirror_jobs for select to signal_hub_vm using (true);
drop policy if exists mirror_mac_select on signal_hub.mirror_jobs;
create policy mirror_mac_select on signal_hub.mirror_jobs for select to signal_hub_mac using (true);
drop policy if exists mirror_mac_update on signal_hub.mirror_jobs;
create policy mirror_mac_update on signal_hub.mirror_jobs for update to signal_hub_mac using (true) with check (true);

-- ---------- cleanup (pg_cron is already installed on this project) ----------

select cron.schedule('signal_hub_inbox_cleanup', '17 11 * * *', $job$
  delete from signal_hub.inbox where acked_at < now() - interval '14 days';
  delete from signal_hub.inbox where consumer like '%-shadow' and received_at < now() - interval '7 days';
  delete from signal_hub.inbox where consumer = 'shadow-digest' and received_at < now() - interval '30 days';
$job$);

select cron.schedule('signal_hub_outbox_cleanup', '23 11 * * *', $job$
  delete from signal_hub.outbox where status in ('sent', 'error') and created_at < now() - interval '30 days';
  delete from signal_hub.mirror_jobs where done_at < now() - interval '30 days';
$job$);
