begin;

alter table public.bp_event_ticket_settings
  add column ticketing_disabled boolean not null default false,
  add constraint bp_ticket_disabled_sales_closed check (not ticketing_disabled or not sales_open);

alter table public.bp_event_ticket_orders
  drop constraint bp_event_ticket_orders_status_check,
  add constraint bp_event_ticket_orders_status_check
    check (status in ('reserved', 'issued', 'expired', 'refunded', 'cancelled')),
  add column cancelled_quantity integer not null default 0 check (cancelled_quantity >= 0 and cancelled_quantity < quantity),
  add column cancellation_requested_at timestamptz,
  add column cancellation_requested_by text,
  add column cancellation_attempted_at timestamptz;

alter table public.bp_event_tickets
  add column cancellation_requested_at timestamptz,
  add column cancellation_requested_by text,
  add column cancelled_at timestamptz;

create index bp_ticket_partial_cancel_queue on public.bp_event_tickets (order_id)
  where cancellation_requested_at is not null and cancelled_at is null;

create index bp_ticket_cancel_queue on public.bp_event_ticket_orders
  (event_id, cancellation_attempted_at nulls first, id)
  where status in ('reserved', 'issued');

create function public.bp_ticket_guard_cancellation() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    if (select s.ticketing_disabled from public.bp_event_ticket_settings s
        where s.event_id = new.event_id for update) then
      raise exception 'TICKETING_DISABLED';
    end if;
  elsif old.cancellation_requested_at is not null then
    if new.status = 'expired' then new.status := 'cancelled'; end if;
    if (new.contact_revision, new.quantity) is distinct from (old.contact_revision, old.quantity) then
      raise exception 'TICKET_CANCELLING';
    end if;
  end if;
  return new;
end;
$$;

create trigger bp_ticket_guard_cancellation before insert or update
on public.bp_event_ticket_orders for each row execute function public.bp_ticket_guard_cancellation();

create function public.bp_ticket_request_cancellation(p_event text, p_order uuid, p_actor text)
returns integer language plpgsql security invoker set search_path = '' as $$
declare requested integer;
begin
  -- Booking, replacement and settings updates also lock this row.
  perform 1 from public.bp_event_ticket_settings where event_id = p_event for update;
  if not found then raise exception 'CONFIG_MISSING'; end if;

  if p_order is null then
    update public.bp_event_ticket_settings
      set ticketing_disabled = true, sales_open = false, updated_at = now(), updated_by = p_actor
      where event_id = p_event and not ticketing_disabled;
  elsif not exists (select 1 from public.bp_event_ticket_orders where id = p_order and event_id = p_event) then
    raise exception 'TICKET_ORDER_MISSING';
  end if;

  update public.bp_event_ticket_orders set
    cancellation_requested_at = now(), cancellation_requested_by = p_actor,
    status = case when checkout_session is null then 'cancelled' else status end
  where event_id = p_event and (p_order is null or id = p_order)
    and status in ('reserved', 'issued') and cancellation_requested_at is null;
  get diagnostics requested = row_count;
  return requested;
end;
$$;

create function public.bp_ticket_request_single_cancel(p_event text, p_order uuid, p_ticket uuid, p_actor text)
returns text language plpgsql security invoker set search_path = '' as $$
declare
  booking public.bp_event_ticket_orders%rowtype;
  pass public.bp_event_tickets%rowtype;
begin
  perform 1 from public.bp_event_ticket_settings where event_id = p_event for update;
  if not found then raise exception 'CONFIG_MISSING'; end if;
  select * into booking from public.bp_event_ticket_orders where event_id = p_event and id = p_order for update;
  if not found then raise exception 'TICKET_ORDER_MISSING'; end if;
  if booking.status <> 'issued' or booking.cancellation_requested_at is not null then
    raise exception 'TICKET_CANCELLING';
  end if;

  select * into pass from public.bp_event_tickets where order_id = p_order and code = p_ticket for update;
  if not found then raise exception 'TICKET_NUMBER_MISSING'; end if;
  if pass.cancellation_requested_at is not null then
    return case when pass.cancelled_at is null then 'pending' else 'cancelled' end;
  end if;
  if pass.checked_in_at is not null then raise exception 'TICKET_ALREADY_USED'; end if;

  if (select count(*) from public.bp_event_tickets
      where order_id = p_order and cancellation_requested_at is null) = 1 then
    perform public.bp_ticket_request_cancellation(p_event, p_order, p_actor);
    return case when booking.checkout_session is null then 'cancelled' else 'pending' end;
  end if;

  if booking.checkout_session is null then
    delete from public.bp_event_tickets where code = pass.code;
    update public.bp_event_ticket_orders set quantity = quantity - 1,
      contact_revision = gen_random_uuid(), email_sent_at = null where id = p_order;
    return 'cancelled';
  end if;

  update public.bp_event_tickets set cancellation_requested_at = now(), cancellation_requested_by = p_actor
    where code = pass.code;
  update public.bp_event_ticket_orders set contact_revision = gen_random_uuid(), email_sent_at = null,
    cancellation_attempted_at = case when cancellation_attempted_at < now() - interval '90 seconds'
      then null else cancellation_attempted_at end
    where id = p_order;
  return 'pending';
end;
$$;

create function public.bp_ticket_finish_single_cancel(p_event text, p_order uuid, p_number integer, p_amount integer)
returns void language plpgsql security invoker set search_path = '' as $$
declare booking public.bp_event_ticket_orders%rowtype;
begin
  select * into booking from public.bp_event_ticket_orders where id = p_order and event_id = p_event for update;
  if not found then raise exception 'TICKET_ORDER_MISSING'; end if;
  if booking.status <> 'issued' or booking.cancellation_requested_at is not null then return; end if;
  if booking.checkout_session is null or booking.unit_pence <> p_amount then raise exception 'STRIPE_MISMATCH'; end if;
  update public.bp_event_tickets set cancelled_at = now()
    where order_id = p_order and number = p_number and cancellation_requested_at is not null and cancelled_at is null;
  if found then
    update public.bp_event_ticket_orders set cancelled_quantity = cancelled_quantity + 1, cancellation_attempted_at = null where id = p_order;
  end if;
end;
$$;

create function public.bp_ticket_pending_cancellations(p_event text)
returns integer language sql stable security invoker set search_path = '' as $$
  select count(*)::integer from public.bp_event_ticket_orders o where o.event_id = p_event
    and (
      (o.status in ('reserved', 'issued') and o.cancellation_requested_at is not null)
      or (o.status = 'issued' and exists (
        select 1 from public.bp_event_tickets t where t.order_id = o.id
          and t.cancellation_requested_at is not null and t.cancelled_at is null
      ))
    );
$$;

create function public.bp_ticket_claim_cancellations(p_event text, p_order uuid)
returns setof public.bp_event_ticket_orders language sql volatile security invoker set search_path = '' as $$
  with batch as (
    select id from public.bp_event_ticket_orders where event_id = p_event
      and (p_order is null or id = p_order)
      and (
        (status in ('reserved', 'issued') and cancellation_requested_at is not null)
        or (status = 'issued' and exists (
          select 1 from public.bp_event_tickets t where t.order_id = bp_event_ticket_orders.id
            and t.cancellation_requested_at is not null and t.cancelled_at is null
        ))
      )
      and (cancellation_attempted_at is null or cancellation_attempted_at < now() - interval '90 seconds')
    order by cancellation_attempted_at nulls first, id limit 4 for update skip locked
  )
  update public.bp_event_ticket_orders o set cancellation_attempted_at = now()
  from batch where o.id = batch.id returning o.*;
$$;

create function public.bp_ticket_restore_requirement(p_event text, p_actor text) returns void
language plpgsql security invoker set search_path = '' as $$
begin
  perform 1 from public.bp_event_ticket_settings where event_id = p_event for update;
  if not found then raise exception 'CONFIG_MISSING'; end if;
  if exists (select 1 from public.bp_event_ticket_orders where event_id = p_event
      and status in ('reserved', 'issued') and cancellation_requested_at is not null) then
    raise exception 'TICKET_CANCELLING';
  end if;
  update public.bp_event_ticket_settings
    set ticketing_disabled = false, sales_open = false, updated_at = now(), updated_by = p_actor
    where event_id = p_event and ticketing_disabled;
end;
$$;

create or replace function public.bp_ticket_check_in(p_event text, p_code uuid, p_actor text) returns text
language plpgsql security invoker set search_path = '' as $$
declare locked_order uuid; check_time timestamptz;
begin
  select o.id into locked_order from public.bp_event_ticket_orders o
    join public.bp_event_tickets t on t.order_id = o.id
    where t.code = p_code and o.event_id = p_event and o.status = 'issued'
      and o.cancellation_requested_at is null for update of o;
  if not found then return 'invalid'; end if;
  select t.checked_in_at into check_time from public.bp_event_tickets t
    where t.code = p_code and t.order_id = locked_order and t.cancellation_requested_at is null for update;
  if not found then return 'invalid'; end if;
  if check_time is not null then return 'already_checked_in'; end if;
  update public.bp_event_tickets set checked_in_at = now(), checked_in_by = p_actor where code = p_code;
  return 'checked_in';
end;
$$;

revoke execute on function public.bp_ticket_guard_cancellation(),
  public.bp_ticket_request_cancellation(text, uuid, text), public.bp_ticket_claim_cancellations(text, uuid),
  public.bp_ticket_restore_requirement(text, text), public.bp_ticket_request_single_cancel(text, uuid, uuid, text),
  public.bp_ticket_finish_single_cancel(text, uuid, integer, integer), public.bp_ticket_pending_cancellations(text) from public, anon, authenticated;
grant execute on function public.bp_ticket_guard_cancellation(),
  public.bp_ticket_request_cancellation(text, uuid, text), public.bp_ticket_claim_cancellations(text, uuid),
  public.bp_ticket_restore_requirement(text, text), public.bp_ticket_request_single_cancel(text, uuid, uuid, text),
  public.bp_ticket_finish_single_cancel(text, uuid, integer, integer), public.bp_ticket_pending_cancellations(text) to service_role;


-- Original paid quantities still reconcile with Stripe. Inventory uses the remaining seats.
create or replace function public.bp_ticket_settings(p_event text, p_capacity integer, p_price integer,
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
  select coalesce(sum(quantity - cancelled_quantity), 0) into allocated from public.bp_event_ticket_orders
    where event_id = p_event and status in ('issued', 'reserved');
  if p_capacity < allocated then raise exception 'CAPACITY_ALLOCATED'; end if;
  insert into public.bp_event_ticket_settings(event_id, capacity, unit_pence, sales_open, updated_by)
    values (p_event, p_capacity, p_price, p_open, p_actor)
    on conflict (event_id) do update set capacity = excluded.capacity, unit_pence = excluded.unit_pence,
      sales_open = excluded.sales_open, updated_by = excluded.updated_by, updated_at = now();
end;
$$;

create or replace function public.bp_ticket_place_order(p_id uuid, p_event text, p_name text, p_email text,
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

  select coalesce(sum(quantity - cancelled_quantity), 0) into allocated from public.bp_event_ticket_orders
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

create or replace function public.bp_ticket_inventory(p_event text) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object(
    'issued', coalesce(sum(quantity - cancelled_quantity) filter (where status = 'issued'), 0),
    'reserved', coalesce(sum(quantity - cancelled_quantity) filter (where status = 'reserved'), 0),
    'gross_pence', coalesce(sum((quantity - cancelled_quantity) * unit_pence::bigint) filter (where status = 'issued'), 0),
    'checked_in', (select count(*) from public.bp_event_tickets t
      join public.bp_event_ticket_orders o on o.id = t.order_id
      where o.event_id = p_event and t.checked_in_at is not null)
  ) from public.bp_event_ticket_orders where event_id = p_event;
$$;

create or replace function public.bp_ticket_edit_order(
  p_event text, p_order uuid, p_revision uuid, p_name text, p_email text, p_quantity integer
) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  saved public.bp_event_ticket_orders%rowtype;
  ticket_capacity integer;
  quantity integer;
  change_count integer;
  allocated integer;
  unused integer;
  name_changed boolean;
  email_changed boolean;
begin
  select capacity into ticket_capacity from public.bp_event_ticket_settings
    where event_id = p_event for update;
  if not found then raise exception 'CONFIG_MISSING'; end if;

  select * into saved from public.bp_event_ticket_orders
    where id = p_order and event_id = p_event for update;
  if not found then raise exception 'TICKET_ORDER_MISSING'; end if;
  if saved.status <> 'issued' then raise exception 'TICKET_ORDER_NOT_ISSUED'; end if;
  if saved.contact_revision is distinct from p_revision then raise exception 'TICKET_ORDER_CHANGED'; end if;

  quantity := coalesce(p_quantity, saved.quantity);
  if quantity not between 1 and 10 then raise exception 'TICKET_QUANTITY_INVALID'; end if;
  name_changed := saved.buyer_name is distinct from p_name;
  email_changed := saved.buyer_email is distinct from p_email;
  change_count := quantity - saved.quantity;

  if change_count <> 0 then
    if saved.issued_by is null or saved.unit_pence <> 0 or saved.checkout_session is not null then
      raise exception 'TICKET_QUANTITY_COMPLIMENTARY_ONLY';
    end if;
    if change_count > 0 then
      select coalesce(sum(o.quantity - o.cancelled_quantity), 0) into allocated from public.bp_event_ticket_orders o
        where event_id = p_event and status in ('issued', 'reserved');
      if allocated + change_count > ticket_capacity then raise exception 'CAPACITY_ALLOCATED'; end if;

      insert into public.bp_event_tickets(order_id, number)
        select p_order, available.number from generate_series(1, 10) available(number)
        where not exists (
          select 1 from public.bp_event_tickets existing
          where existing.order_id = p_order and existing.number = available.number
        )
        order by available.number limit change_count;
    else
      -- The door check-in operation locks the same rows. Wait for any in-progress scan.
      perform 1 from public.bp_event_tickets where order_id = p_order order by number for update;
      select count(*) into unused from public.bp_event_tickets
        where order_id = p_order and checked_in_at is null;
      if unused < -change_count then raise exception 'TICKETS_ALREADY_USED'; end if;

      delete from public.bp_event_tickets
        where code in (
          select code from public.bp_event_tickets
          where order_id = p_order and checked_in_at is null
          order by number desc limit (-change_count)
        );
    end if;
  end if;

  if name_changed or email_changed or change_count <> 0 then
    update public.bp_event_ticket_orders set
      buyer_name = p_name,
      buyer_email = p_email,
      quantity = coalesce(p_quantity, saved.quantity),
      contact_revision = gen_random_uuid(),
      email_sent_at = case when email_changed or change_count <> 0 then null else saved.email_sent_at end
    where id = p_order;
  end if;

  return jsonb_build_object(
    'changedName', name_changed, 'changedEmail', email_changed, 'changedQuantity', change_count <> 0
  );
end;
$$;

create or replace function public.bp_ticket_replace_order(
  p_event text, p_original uuid, p_id uuid, p_name text, p_email text, p_quantity integer,
  p_unit_pence integer, p_session text, p_actor text
) returns uuid
language plpgsql security invoker set search_path = '' as $$
declare
  event_row public.events%rowtype;
  original public.bp_event_ticket_orders%rowtype;
  existing public.bp_event_ticket_orders%rowtype;
  ticket_capacity integer;
  allocated integer;
begin
  select * into event_row from public.events where id::text = p_event for update;
  if not found then raise exception 'EVENT_MISSING'; end if;
  select capacity into ticket_capacity from public.bp_event_ticket_settings where event_id = p_event for update;
  if not found then raise exception 'CONFIG_MISSING'; end if;

  select * into original from public.bp_event_ticket_orders where id = p_original and event_id = p_event for update;
  if not found then raise exception 'TICKET_ORDER_MISSING'; end if;
  if original.status <> 'refunded' or original.checkout_session is null then
    raise exception 'TICKET_REPLACEMENT_REFUND_REQUIRED';
  end if;
  if exists (select 1 from public.bp_event_tickets where order_id = p_original and checked_in_at is not null) then
    raise exception 'TICKET_REPLACEMENT_USED';
  end if;

  select * into existing from public.bp_event_ticket_orders where id = p_id;
  if found then
    if existing.replaces_order_id is distinct from p_original or existing.status not in ('reserved','issued')
      or existing.buyer_name <> p_name or existing.buyer_email <> p_email
      or existing.quantity <> p_quantity or existing.unit_pence <> p_unit_pence
      or existing.checkout_session is distinct from p_session then
      raise exception 'ORDER_CONFLICT';
    end if;
    return existing.id;
  end if;

  if exists (select 1 from public.bp_event_ticket_orders
    where replaces_order_id = p_original and status in ('reserved','issued','refunded')) then
    raise exception 'TICKET_REPLACEMENT_EXISTS';
  end if;
  if event_row.start_at <= now() then raise exception 'EVENT_ENDED'; end if;
  if p_quantity is null or p_quantity not between 1 and 10 then raise exception 'TICKET_QUANTITY_INVALID'; end if;
  if p_unit_pence is null or not (p_unit_pence = 0 or p_unit_pence between 30 and 1000000)
    or ((p_unit_pence > 0) <> (p_session is not null)) or p_actor is null then
    raise exception 'TICKET_REPLACEMENT_PRICE';
  end if;
  select coalesce(sum(o.quantity - o.cancelled_quantity), 0) into allocated from public.bp_event_ticket_orders o
    where event_id = p_event and status in ('issued', 'reserved');
  if allocated + p_quantity > ticket_capacity then raise exception 'CAPACITY_ALLOCATED'; end if;

  insert into public.bp_event_ticket_orders(
    id, event_id, event_title, event_start, event_location, buyer_name, buyer_email,
    quantity, unit_pence, status, checkout_session, issued_by, replaces_order_id
  ) values (
    p_id, p_event, event_row.title, event_row.start_at, event_row.location, p_name, p_email,
    p_quantity, p_unit_pence, case when p_session is null then 'issued' else 'reserved' end,
    p_session, case when p_session is null then p_actor else null end, p_original
  );
  if p_session is null then
    insert into public.bp_event_tickets(order_id, number)
      select p_id, n from generate_series(1, p_quantity) n;
  end if;
  return p_id;
end;
$$;

notify pgrst, 'reload schema';

commit;
