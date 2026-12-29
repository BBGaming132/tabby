-- Tabby import migration. Apply after schema.sql and recurring-corrections.sql.
-- Additive, Tabby-only; no changes to existing records, authentication, or other app tables.
begin;
create table if not exists public.tabby_import_batches (
 id uuid primary key, circle_id uuid not null references public.tabby_circles(id),
 created_by uuid not null references auth.users(id), created_at timestamptz not null default now(),
 request_hash bytea not null check(octet_length(request_hash)=32),
 row_count integer not null check(row_count between 1 and 100),
 undone_at timestamptz, undone_by uuid references auth.users(id),
 unique(id,circle_id)
);
alter table public.tabby_entries add column if not exists import_batch_id uuid;
-- Reapplying the migration is safe; do not drop an active constraint.
do $$ begin
 if not exists(select 1 from pg_constraint where conname='tabby_entries_import_batch_fk' and conrelid='public.tabby_entries'::regclass) then
  alter table public.tabby_entries add constraint tabby_entries_import_batch_fk foreign key(import_batch_id,circle_id) references public.tabby_import_batches(id,circle_id);
 end if;
end $$;
create index if not exists tabby_entries_import_batch_idx on public.tabby_entries(import_batch_id) where import_batch_id is not null;
alter table public.tabby_import_batches enable row level security;
revoke all on public.tabby_import_batches from public,anon,authenticated;
-- Batch metadata is private. Activity history uses existing RLS-protected entry rows.

create or replace function tabby_private.import_expenses(c uuid,b uuid,rows jsonb) returns jsonb
 language plpgsql security definer set search_path='' as $$
declare u uuid:=tabby_private.require_user(); member_id uuid; old public.tabby_import_batches; x jsonb; sh jsonb;
 a integer; day date; title text; vendor text; category text; normalized text; clean_shares jsonb; record_id uuid; n integer;
 h bytea;
begin
 if c is null or b is null or not tabby_private.is_member(c) then raise exception 'You do not have access to this circle.' using errcode='42501'; end if;
 if rows is null or jsonb_typeof(rows)<>'array' or jsonb_array_length(rows)<1 or jsonb_array_length(rows)>100 or octet_length(rows::text)>400000 then raise exception 'Import 1–100 reviewed expenses.'; end if;
 n:=jsonb_array_length(rows); h:=pg_catalog.sha256(pg_catalog.convert_to(rows::text,'UTF8'));
 -- Serialize import and undo operations for the same destination circle.
 perform 1 from public.tabby_circles where id=c for update;
 if not tabby_private.is_member(c) then raise exception 'Circle membership changed.' using errcode='42501'; end if;
 select id into member_id from public.tabby_members where circle_id=c and user_id=u;
 if member_id is null then raise exception 'Payer must be the signed-in member.' using errcode='42501'; end if;
 select * into old from public.tabby_import_batches where id=b;
 if found then
  if old.circle_id<>c or old.created_by<>u or old.request_hash<>h then raise exception 'Batch identifier unavailable.' using errcode='42501'; end if;
  return jsonb_build_object('status',case when old.undone_at is null then 'imported' else 'void' end,'count',old.row_count,'batchId',b,'reused',true);
 end if;
 insert into public.tabby_import_batches(id,circle_id,created_by,request_hash,row_count) values(b,c,u,h,n);
 for x in select value from jsonb_array_elements(rows) loop
  if jsonb_typeof(x)<>'object' or exists(select 1 from jsonb_object_keys(x) k where k not in ('date','title','amount','vendor','category','shares')) then raise exception 'Unrecognized expense fields.'; end if;
  if jsonb_typeof(x->'date') is distinct from 'string' or (x->>'date')!~'^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then raise exception 'Choose a valid YYYY-MM-DD expense date.'; end if;
  day:=(x->>'date')::date;
  if day<date '1900-01-01' or day>date '2200-12-31' then raise exception 'Expense date outside supported range.';end if;
  if jsonb_typeof(x->'amount') is distinct from 'number' or (x->>'amount')!~'^[0-9]+$' then raise exception 'Expense amount must be positive USD whole cents.';end if;
  a:=(x->>'amount')::integer;
  if a<1 or a>100000000 then raise exception 'Expense amount outside supported range.'; end if;
  if jsonb_typeof(x->'title') is distinct from 'string' or (x?'vendor' and jsonb_typeof(x->'vendor') is distinct from 'string') or (x?'category' and jsonb_typeof(x->'category') is distinct from 'string') then raise exception 'Expense text must use approved fields.';end if;
  title:=btrim(x->>'title');vendor:=nullif(btrim(coalesce(x->>'vendor','')),'');category:=nullif(btrim(coalesce(x->>'category','')),'');
  if length(title)<1 or length(title)>120 or length(vendor)>120 or length(category)>60 or title~'[[:cntrl:]]' or coalesce(vendor,'')~'[[:cntrl:]]' or coalesce(category,'')~'[[:cntrl:]]' or title~'^[=+@-]' or coalesce(vendor,'')~'^[=+@-]' or coalesce(category,'')~'^[=+@-]' then raise exception 'Expense text is invalid or too long.';end if;
  -- Sign convention alone cannot establish that a row is a posted purchase.
  if exists(select 1 from unnest(array[title,coalesce(vendor,''),coalesce(category,'')]) as field(v) where v~*'\m(credit[ -]?card payment|card (repayment|payment)|cc payment|payment (thank you|received)|thank you payment|(bank|balance|wire|ach|account) transfer|transfer (to|from)|cash (advance|withdrawal)|atm withdrawal|refund|reimbursement|pending transaction)\M') or coalesce(category,'')~*'^(payments?|transfers?|refunds?|credits?|reimbursements?|pending|balance transfers?|credit card payments?)$' then raise exception 'Explicit payments, transfers, refunds, reimbursements and pending transactions cannot be imported as expenses.';end if;
  -- Protect against accidentally mapped account/card columns or identifying statement text.
  if exists(select 1 from unnest(array[title,coalesce(vendor,''),coalesce(category,'')]) as text_field(v) where v~'[0-9]{9,}|([0-9][ -]?){12,}|[xX*•]{3,}[[:space:]]*[0-9]{4,}' or v~*'(acct|account|card|routing)[[:space:]]*((number|ending|ending in|last 4)[[:space:]]*)?[#x*•:-]*[[:space:]]*[0-9]{4,}') then raise exception 'Remove account/card identifiers or long numeric identifiers from the expense text.';end if;
  -- Identical date, amount, description and payer in this circle is conservative dedupe.
  -- Do not silently merge, overwrite or confirm anything. A match rolls back the entire batch.
  normalized:=lower(btrim(regexp_replace(title,'[[:space:]]+',' ','g')));
  if exists(select 1 from public.tabby_entries e where e.circle_id=c and e.kind='expense' and e.status<>'void' and e.payer_id=member_id and e.date=day and e.amount=a and lower(btrim(regexp_replace(e.title,'[[:space:]]+',' ','g')))=normalized) then raise exception 'A matching expense already exists. Refresh and review this batch.' using errcode='23505'; end if;
  if jsonb_typeof(x->'shares') is distinct from 'array' or jsonb_array_length(x->'shares')<1 or jsonb_array_length(x->'shares')>100 then raise exception 'Select at least one share.';end if;
  clean_shares:='[]'::jsonb;
  for sh in select value from jsonb_array_elements(x->'shares') loop
   if jsonb_typeof(sh)<>'object' or exists(select 1 from jsonb_object_keys(sh) k where k not in ('personId','amount')) or jsonb_typeof(sh->'personId') is distinct from 'string' or jsonb_typeof(sh->'amount') is distinct from 'number' or (sh->>'amount')!~'^[0-9]+$' then raise exception 'Invalid share.';end if;
   clean_shares:=clean_shares||jsonb_build_array(jsonb_build_object('personId',(sh->>'personId')::uuid,'amount',(sh->>'amount')::integer));
  end loop;
  perform tabby_private.validate_shares(c,a,clean_shares);
  record_id:=(tabby_private.command('add_entry',jsonb_build_object('circleId',c,'kind','expense','title',title,'amount',a,'payerId',member_id,'shares',clean_shares,'date',day,'vendor',vendor,'category',category))->>'id')::uuid;
  update public.tabby_entries set import_batch_id=b where id=record_id and circle_id=c;
 end loop;
 insert into public.tabby_audit(circle_id,actor_id,action,record_id,detail) values(c,u,'import_batch_committed',b,jsonb_build_object('count',n));
 return jsonb_build_object('status','imported','count',n,'batchId',b,'reused',false);
end $$;

create or replace function tabby_private.undo_import(c uuid,b uuid) returns jsonb
 language plpgsql security definer set search_path='' as $$
declare u uuid:=tabby_private.require_user(); old public.tabby_import_batches; owns boolean; e public.tabby_entries; n integer:=0;
begin
 if c is null or b is null or not tabby_private.is_member(c) then raise exception 'You do not have access to this circle.' using errcode='42501'; end if;
 perform 1 from public.tabby_circles where id=c for update;
 if not tabby_private.is_member(c) then raise exception 'Circle membership changed.' using errcode='42501'; end if;
 select * into old from public.tabby_import_batches where id=b and circle_id=c for update;
 if not found then raise exception 'Import batch not found.';end if;
 select owner_id=u into owns from public.tabby_circles where id=c;
 if old.created_by<>u and not owns then raise exception 'Only the importer or circle owner can undo this batch.' using errcode='42501';end if;
 -- Do not remove unrelated entries. Existing void records are preserved; undo is repeatable.
 for e in select * from public.tabby_entries where import_batch_id=b and circle_id=c and status<>'void' for update loop
  perform tabby_private.command('void_entry',jsonb_build_object('id',e.id,'reason','Undo reviewed expense import'));n:=n+1;
 end loop;
 if old.undone_at is null then
  update public.tabby_import_batches set undone_at=now(),undone_by=u where id=b and circle_id=c;
  insert into public.tabby_audit(circle_id,actor_id,action,record_id,detail) values(c,u,'import_batch_void',b,jsonb_build_object('count',n));
 end if;
 return jsonb_build_object('status','void','count',n,'batchId',b);
end $$;
create or replace function public.tabby_import_expenses(circle_id uuid,batch_id uuid,expense_rows jsonb) returns jsonb language sql security invoker set search_path='' as $$ select tabby_private.import_expenses(circle_id,batch_id,expense_rows) $$;
create or replace function public.tabby_undo_import(circle_id uuid,batch_id uuid) returns jsonb language sql security invoker set search_path='' as $$ select tabby_private.undo_import(circle_id,batch_id) $$;
revoke all on function tabby_private.import_expenses(uuid,uuid,jsonb),tabby_private.undo_import(uuid,uuid),public.tabby_import_expenses(uuid,uuid,jsonb),public.tabby_undo_import(uuid,uuid) from public,anon,authenticated;
grant execute on function tabby_private.import_expenses(uuid,uuid,jsonb),tabby_private.undo_import(uuid,uuid),public.tabby_import_expenses(uuid,uuid,jsonb),public.tabby_undo_import(uuid,uuid) to authenticated;
commit;
