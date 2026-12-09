begin;

create table public.bp_event_ticket_settings (
  event_id text primary key,
  capacity integer not null check (capacity between 1 and 100000),
  unit_pence integer not null check (unit_pence = 0 or unit_pence between 30 and 1000000),
  sales_open boolean not null default false,
  updated_by text not null,
  updated_at timestamptz not null default now()
);

create table public.bp_event_ticket_orders (
  id uuid primary key,
  event_id text not null references public.bp_event_ticket_settings(event_id),
  event_title text not null,
  event_start timestamptz not null,
  event_location text,
  buyer_name text not null,
  buyer_email text not null,
  quantity integer not null check (quantity between 1 and 10),
  unit_pence integer not null check (unit_pence between 0 and 1000000),
  status text not null check (status in ('reserved', 'issued', 'expired', 'refunded')),
  checkout_session text unique,
  issued_by text,
  email_sent_at timestamptz,
  created_at timestamptz not null default now(),
  check (status <> 'reserved' or checkout_session is not null),
  check ((unit_pence > 0) = (checkout_session is not null))
);

create index bp_event_ticket_orders_inventory on public.bp_event_ticket_orders(event_id, status);
create index bp_event_ticket_orders_email_lookup on public.bp_event_ticket_orders(event_id, buyer_email);
create index bp_event_ticket_orders_recent on public.bp_event_ticket_orders(event_id, created_at desc);

create table public.bp_event_tickets (
  code uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.bp_event_ticket_orders(id),
  number integer not null check (number between 1 and 10),
  checked_in_at timestamptz,
  checked_in_by text,
  unique (order_id, number)
);

create table public.bp_event_ticket_attempts (
  bucket text primary key,
  period timestamptz not null,
  attempts integer not null
);
create index bp_event_ticket_attempts_period on public.bp_event_ticket_attempts(period);

alter table public.bp_event_ticket_settings enable row level security;
alter table public.bp_event_ticket_orders enable row level security;
alter table public.bp_event_tickets enable row level security;
alter table public.bp_event_ticket_attempts enable row level security;

revoke all on public.bp_event_ticket_settings, public.bp_event_ticket_orders,
  public.bp_event_tickets, public.bp_event_ticket_attempts from public, anon, authenticated;
grant select, insert, update on public.bp_event_ticket_settings, public.bp_event_ticket_orders,
  public.bp_event_tickets to service_role;
grant select, insert, update, delete on public.bp_event_ticket_attempts to service_role;

create function public.bp_ticket_attempt(p_bucket text) returns boolean
language plpgsql security invoker set search_path = '' as $$
declare
  current_period timestamptz := date_bin(interval '10 minutes', now(), timestamptz '2000-01-01');
  attempt_count integer;
begin
  delete from public.bp_event_ticket_attempts where period < current_period - interval '1 hour';
  insert into public.bp_event_ticket_attempts as previous (bucket, period, attempts)
    values (p_bucket, current_period, 1)
    on conflict (bucket) do update set
      period = excluded.period,
      attempts = case when previous.period = excluded.period then least(previous.attempts + 1, 121) else 1 end
    returning attempts into attempt_count;
  return attempt_count <= 20;
end;
$$;

create function public.bp_ticket_settings(p_event text, p_capacity integer, p_price integer,
  p_open boolean, p_actor text) returns void
language plpgsql security invoker set search_path = '' as $$
declare
  event_row public.events%rowtype;
  allocated integer;
begin
  select * into event_row from public.events where id::text = p_event for update;
  if not found then raise exception 'EVENT_MISSING'; end if;
  if coalesce(event_row.repeat_rule::text, 'none') <> 'none' then raise exception 'REPEATING_EVENT'; end if;
  if p_open and (event_row.is_published is not true or event_row.start_at <= now()) then
    raise exception 'EVENT_NOT_OPEN';
  end if;
  perform 1 from public.bp_event_ticket_settings where event_id = p_event for update;
  select coalesce(sum(quantity), 0) into allocated from public.bp_event_ticket_orders
    where event_id = p_event and status in ('issued', 'reserved');
  if p_capacity < allocated then raise exception 'CAPACITY_ALLOCATED'; end if;
  insert into public.bp_event_ticket_settings(event_id, capacity, unit_pence, sales_open, updated_by)
    values (p_event, p_capacity, p_price, p_open, p_actor)
    on conflict (event_id) do update set capacity = excluded.capacity, unit_pence = excluded.unit_pence,
      sales_open = excluded.sales_open, updated_by = excluded.updated_by, updated_at = now();
end;
$$;

create function public.bp_ticket_place_order(p_id uuid, p_event text, p_name text, p_email text,
  p_quantity integer, p_price integer, p_session text, p_actor text) returns public.bp_event_ticket_orders
language plpgsql security invoker set search_path = '' as $$
declare
  event_row public.events%rowtype;
  config public.bp_event_ticket_settings%rowtype;
  ticket_order public.bp_event_ticket_orders%rowtype;
  allocated integer;
begin
  select * into event_row from public.events where id::text = p_event for update;
  if not found then raise exception 'EVENT_MISSING'; end if;
  select * into config from public.bp_event_ticket_settings where event_id = p_event for update;
  if not found then raise exception 'CONFIG_MISSING'; end if;

  select * into ticket_order from public.bp_event_ticket_orders where id = p_id;
  if found then
    if ticket_order.event_id <> p_event or ticket_order.buyer_email <> p_email
      or ticket_order.buyer_name <> p_name or ticket_order.quantity <> p_quantity
      or ticket_order.issued_by is distinct from p_actor
      or ticket_order.checkout_session is distinct from p_session then raise exception 'ORDER_CONFLICT'; end if;
    return ticket_order;
  end if;

  if coalesce(event_row.repeat_rule::text, 'none') <> 'none' then raise exception 'REPEATING_EVENT'; end if;
  if p_actor is null then
    if config.sales_open is not true or event_row.is_published is not true or event_row.start_at <= now()
      then raise exception 'EVENT_NOT_OPEN'; end if;
    if config.unit_pence <> p_price then raise exception 'PRICE_CHANGED'; end if;
    if exists (select 1 from public.bp_event_ticket_orders
      where event_id = p_event and buyer_email = p_email and issued_by is null
        and (status = 'reserved' or (p_price = 0 and unit_pence = 0 and status = 'issued')))
      then raise exception 'EXISTING_BOOKING'; end if;
  elsif p_price <> 0 or p_session is not null then
    raise exception 'ORDER_CONFLICT';
  elsif coalesce(event_row.end_at, event_row.start_at) <= now() then
    raise exception 'EVENT_ENDED';
  end if;

  select coalesce(sum(quantity), 0) into allocated from public.bp_event_ticket_orders
    where event_id = p_event and status in ('issued', 'reserved');
  if allocated + p_quantity > config.capacity then raise exception 'CAPACITY_ALLOCATED'; end if;
  insert into public.bp_event_ticket_orders(id, event_id, event_title, event_start, event_location,
    buyer_name, buyer_email, quantity, unit_pence, status, checkout_session, issued_by)
    values (p_id, p_event, event_row.title, event_row.start_at, event_row.location, p_name, p_email,
      p_quantity, p_price, case when p_session is null then 'issued' else 'reserved' end, p_session, p_actor)
    returning * into ticket_order;
  if ticket_order.status = 'issued' then
    insert into public.bp_event_tickets(order_id, number)
      select p_id, n from generate_series(1, p_quantity) n;
  end if;
  return ticket_order;
end;
$$;

create function public.bp_ticket_stripe_result(p_id uuid, p_session text, p_event text,
  p_currency text, p_total integer, p_paid boolean) returns text
language plpgsql security invoker set search_path = '' as $$
declare ticket_order public.bp_event_ticket_orders%rowtype;
begin
  select * into ticket_order from public.bp_event_ticket_orders where id = p_id for update;
  if not found then return 'missing'; end if;
  if ticket_order.checkout_session is distinct from p_session or ticket_order.event_id <> p_event
    or p_currency is distinct from 'gbp' or p_total is distinct from ticket_order.quantity * ticket_order.unit_pence
    then raise exception 'STRIPE_MISMATCH'; end if;
  if ticket_order.status <> 'reserved' then
    if p_paid and ticket_order.status not in ('issued', 'refunded') then raise exception 'STRIPE_MISMATCH'; end if;
    return ticket_order.status;
  end if;
  if p_paid then
    insert into public.bp_event_tickets(order_id, number)
      select p_id, n from generate_series(1, ticket_order.quantity) n;
    update public.bp_event_ticket_orders set status = 'issued' where id = p_id;
    return 'issued';
  end if;
  update public.bp_event_ticket_orders set status = 'expired' where id = p_id;
  return 'expired';
end;
$$;

create function public.bp_ticket_refund(p_id uuid, p_event text, p_currency text, p_total integer) returns text
language plpgsql security invoker set search_path = '' as $$
declare ticket_order public.bp_event_ticket_orders%rowtype;
begin
  select * into ticket_order from public.bp_event_ticket_orders where id = p_id for update;
  if not found then return 'missing'; end if;
  if ticket_order.event_id <> p_event or ticket_order.checkout_session is null
    or p_currency is distinct from 'gbp' or p_total is distinct from ticket_order.quantity * ticket_order.unit_pence
    or ticket_order.status = 'expired' then raise exception 'STRIPE_MISMATCH'; end if;
  update public.bp_event_ticket_orders set status = 'refunded' where id = p_id;
  return 'refunded';
end;
$$;

create function public.bp_ticket_inventory(p_event text) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object(
    'issued', coalesce(sum(quantity) filter (where status = 'issued'), 0),
    'reserved', coalesce(sum(quantity) filter (where status = 'reserved'), 0),
    'gross_pence', coalesce(sum(quantity * unit_pence::bigint) filter (where status = 'issued'), 0),
    'checked_in', (select count(*) from public.bp_event_tickets t
      join public.bp_event_ticket_orders o on o.id = t.order_id
      where o.event_id = p_event and t.checked_in_at is not null)
  ) from public.bp_event_ticket_orders where event_id = p_event;
$$;

create function public.bp_ticket_check_in(p_event text, p_code uuid, p_actor text) returns text
language plpgsql security invoker set search_path = '' as $$
declare check_time timestamptz;
begin
  select t.checked_in_at into check_time from public.bp_event_tickets t
    join public.bp_event_ticket_orders o on o.id = t.order_id
    where t.code = p_code and o.event_id = p_event and o.status = 'issued' for update of t;
  if not found then return 'invalid'; end if;
  if check_time is not null then return 'already_checked_in'; end if;
  update public.bp_event_tickets set checked_in_at = now(), checked_in_by = p_actor where code = p_code;
  return 'checked_in';
end;
$$;

create function public.bp_ticket_guard_event() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'DELETE' then
    if exists (select 1 from public.bp_event_ticket_settings where event_id = old.id::text)
      then raise exception 'Close sales and keep this event to preserve its Ticket Hub records.'; end if;
    return old;
  end if;
  if new.repeat_rule is distinct from old.repeat_rule and coalesce(new.repeat_rule::text, 'none') <> 'none'
    and exists (select 1 from public.bp_event_ticket_settings where event_id = old.id::text)
    then raise exception 'Ticket Hub events cannot be changed into a repeating series.'; end if;
  return new;
end;
$$;
create trigger bp_ticket_guard_event before delete or update of repeat_rule on public.events
for each row execute function public.bp_ticket_guard_event();

revoke all on function public.bp_ticket_attempt(text),
  public.bp_ticket_settings(text, integer, integer, boolean, text),
  public.bp_ticket_place_order(uuid, text, text, text, integer, integer, text, text),
  public.bp_ticket_stripe_result(uuid, text, text, text, integer, boolean),
  public.bp_ticket_refund(uuid, text, text, integer),
  public.bp_ticket_inventory(text), public.bp_ticket_check_in(text, uuid, text),
  public.bp_ticket_guard_event() from public, anon, authenticated;
grant execute on function public.bp_ticket_attempt(text),
  public.bp_ticket_settings(text, integer, integer, boolean, text),
  public.bp_ticket_place_order(uuid, text, text, text, integer, integer, text, text),
  public.bp_ticket_stripe_result(uuid, text, text, text, integer, boolean),
  public.bp_ticket_refund(uuid, text, text, integer),
  public.bp_ticket_inventory(text), public.bp_ticket_check_in(text, uuid, text),
  public.bp_ticket_guard_event() to service_role;

commit;
