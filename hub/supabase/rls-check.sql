-- rls-check.sql: proves each role can do exactly its part of the contract.
-- Runs in one transaction and ROLLS BACK, so it leaves nothing behind.
-- Needs a session allowed to SET ROLE to both roles (a local test database,
-- or psql logged in as each role after the passwords are set; see RUNBOOK).
\set ON_ERROR_STOP on
begin;

-- VM: publish an inbox row twice (the second is a silent no-op), a mirror job.
set local role signal_hub_vm;
insert into signal_hub.inbox (consumer, msg_key, envelope, msg_ts) values ('my-memo', 'k1', '{"envelope":{}}', 1) on conflict do nothing;
insert into signal_hub.inbox (consumer, msg_key, envelope, msg_ts) values ('my-memo', 'k1', '{"envelope":{}}', 1) on conflict do nothing;
insert into signal_hub.inbox (consumer, msg_key, envelope, msg_ts) values ('my-memo-shadow', 'k1', '{"envelope":{}}', 1) on conflict do nothing;
insert into signal_hub.mirror_jobs (kind, payload, dedupe_key) values ('apple_note', '{"title":"t"}', 'n1') on conflict do nothing;
-- VM cannot read the inbox back.
do $$ begin perform 1 from signal_hub.inbox; raise exception 'FAIL: vm read inbox'; exception when insufficient_privilege then raise notice 'ok: vm cannot read inbox'; end $$;
reset role;

-- Mac: sees only my-memo rows, acks one, queues a reply.
set local role signal_hub_mac;
do $$ declare n int; begin select count(*) into n from signal_hub.inbox; if n <> 1 then raise exception 'FAIL: mac sees % inbox rows', n; end if; raise notice 'ok: mac sees only the my-memo row'; end $$;
update signal_hub.inbox set acked_at = now() where msg_key = 'k1';
insert into signal_hub.outbox (requested_by, target_kind, body, dedupe_key) values ('my-memo', 'my_memo_group', 'hi', 'job1-1');
-- The My Memo companion's own form (lane X4): a repeat with the same key is a silent no-op.
insert into signal_hub.outbox (requested_by, target_kind, body, dedupe_key) values ('my-memo', 'my_memo_group', 'hi', 'job1-1') on conflict (dedupe_key) do nothing;
do $$ declare n int; begin select count(*) into n from signal_hub.outbox where dedupe_key = 'job1-1'; if n <> 1 then raise exception 'FAIL: % rows for job1-1', n; end if; raise notice 'ok: a repeated reply with the same dedupe_key is one row'; end $$;
do $$ begin insert into signal_hub.outbox (requested_by, target_kind, body, dedupe_key) values ('church', 'note_to_self', 'x', 'j2'); raise exception 'FAIL: mac posed as another requester'; exception when insufficient_privilege then raise notice 'ok: mac can only queue as my-memo'; end $$;
do $$ begin insert into signal_hub.outbox (requested_by, target_kind, body, dedupe_key) values ('my-memo', 'any_group', 'x', 'j3'); raise exception 'FAIL: arbitrary target'; exception when check_violation then raise notice 'ok: only my_memo_group or note_to_self'; end $$;
do $$ begin update signal_hub.inbox set envelope = '{}' where msg_key = 'k1'; raise exception 'FAIL: mac rewrote an envelope'; exception when insufficient_privilege then raise notice 'ok: mac can only set acked_at'; end $$;
update signal_hub.mirror_jobs set done_at = now(), result = '{"ok":true}', attempts = 1 where dedupe_key = 'n1';
reset role;

-- VM: claims and completes the reply exactly as hub/lib/supabase.js does.
set local role signal_hub_vm;
do $$ declare r record; begin
  update signal_hub.outbox set status = 'sending' where id = (select id from signal_hub.outbox where status = 'pending' order by id limit 1 for update skip locked) returning id, target_kind, body into r;
  if r.id is null then raise exception 'FAIL: vm could not claim'; end if;
  update signal_hub.outbox set status = 'sent', sent_at = now(), error = null where id = r.id;
  raise notice 'ok: vm claimed and marked sent';
end $$;
do $$ begin update signal_hub.outbox set body = 'tampered'; raise exception 'FAIL: vm rewrote a body'; exception when insufficient_privilege then raise notice 'ok: vm can only set status, sent_at, error'; end $$;
reset role;

-- anon and authenticated: nothing at all.
set local role anon;
do $$ begin perform 1 from signal_hub.outbox; raise exception 'FAIL: anon read'; exception when insufficient_privilege then raise notice 'ok: anon has no access'; end $$;
reset role;

rollback;
