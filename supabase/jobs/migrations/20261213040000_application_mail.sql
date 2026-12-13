-- Jobs only. Rollback: disable route, revoke service_role execute, preserve ledger.
create table calsie_private.mail_events(
 seq bigint generated always as identity primary key,
 owner_id uuid references auth.users(id) on delete cascade not null,
 job text not null, attempt uuid not null, connection_id uuid not null,
 stage text not null check(stage in ('preview','approved','dispatch','sent','retryable','rejected','unknown')),
 created timestamptz default clock_timestamp() not null,
 code text, provider text, unique(attempt,stage)
);
create index mail_history on calsie_private.mail_events(owner_id,seq desc);
alter table calsie_private.mail_events enable row level security;
revoke all on calsie_private.mail_events from anon,authenticated,public;

create function public.calsie_mail(u uuid, op text, p jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 e calsie_private.mail_events%rowtype;
 g calsie_private.gmail_connections%rowtype;
 a uuid:=(p->>'attempt')::uuid;
 k text;
 s text;
begin
 perform pg_advisory_xact_lock(hashtextextended(u::text,0));
 -- Sweep abandoned work on tracker refresh. Never replay a possible send.
 insert into calsie_private.mail_events(owner_id,job,attempt,connection_id,stage,code)
 select u,job,attempt,connection_id,case when stage='approved' then 'retryable' else 'unknown' end,'TIMEOUT'
 from (select distinct on (attempt) * from calsie_private.mail_events where owner_id=u order by attempt,seq desc) t
 where stage in ('approved','dispatch') and created<now()-interval '2 minutes';
 if op='list' then
  return (select coalesce(jsonb_agg(jsonb_build_object('id',d.id::text,'title',d.job_snapshot->>'title',
   'company',d.job_snapshot->>'company','stage',m.stage,'time',m.created,'code',m.code) order by d.reviewed_at desc),'[]')
   from public.calsie_job_swipe_decisions d left join lateral (
    select stage,created,code from calsie_private.mail_events where owner_id=u and job=d.source_table||':'||d.source_job_id
    and stage<>'preview' order by seq desc limit 1) m on true
   where d.user_id=u and d.agent_id=(p->>'agent')::uuid and d.decision='approved');
 end if;
 select * into e from calsie_private.mail_events where owner_id=u and attempt=a order by seq desc limit 1;
 if op='finish' then
  s:=p->>'stage';
  if e.seq is null or not ((e.stage='approved' and s in ('retryable','rejected')) or
   (e.stage='dispatch' and s in ('sent','unknown','rejected','retryable'))) or
   (s='sent' and coalesce(p->>'provider','')='') then raise exception 'invalid transition'; end if;
  insert into calsie_private.mail_events(owner_id,job,attempt,connection_id,stage,code,provider)
   values(u,e.job,a,e.connection_id,s,p->>'code',p->>'provider');
  return '{"ok":true}';
 end if;
 select d.source_table||':'||d.source_job_id into k from public.calsie_job_swipe_decisions d
 join public.calsie_agents c on c.id=d.agent_id and c.user_id=u
 where d.user_id=u and d.id::text=p->>'id' and d.decision='approved' and c.status='active' for share;
 if k is null then return '{"error":"Select an approved job in an active campaign."}'; end if;
 select * into g from calsie_private.gmail_connections where user_id=u and status='connected' for share;
 if g.id is null or position('https://www.googleapis.com/auth/gmail.send' in coalesce(g.scope,''))=0 then
  return '{"error":"Connect Gmail first."}'; end if;
 if op='preview' then
  insert into calsie_private.mail_events(owner_id,job,attempt,connection_id,stage) values(u,k,a,g.id,'preview');
  return jsonb_build_object('sender',g.gmail_email,'binding',g.updated_at);
 end if;
 if e.seq is null or e.job<>k or e.connection_id<>g.id or g.updated_at is distinct from (p->>'binding')::timestamptz
 or e.created<now()-interval '10 minutes' then return '{"error":"Preview again."}'; end if;
 if op='approve' and e.stage='preview' then
  if exists(select 1 from calsie_private.mail_events x where owner_id=u and (
   (stage in ('sent','unknown') and (job=k or created>now()-interval '1 hour')) or
   (stage in ('approved','dispatch') and not exists(select 1 from calsie_private.mail_events y
    where y.attempt=x.attempt and y.seq>x.seq)))) then
   return '{"error":"Check tracker status. One application per hour and one delivery per job."}';
  end if;
  s:='approved';
 elsif op='dispatch' and e.stage='approved' then s:='dispatch';
 else return '{"error":"Already processed. Refresh the tracker."}'; end if;
 insert into calsie_private.mail_events(owner_id,job,attempt,connection_id,stage) values(u,k,a,g.id,s);
 if s='approved' then return jsonb_build_object('cipher',g.token_ciphertext); end if;
 return '{"ok":true}';
end $$;
revoke all on function public.calsie_mail(uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.calsie_mail(uuid,text,jsonb) to service_role;
