begin;

alter table public.bp_event_ticket_orders
  add column if not exists replaces_order_id uuid references public.bp_event_ticket_orders(id);

create unique index bp_ticket_one_active_replacement
  on public.bp_event_ticket_orders(replaces_order_id)
  where replaces_order_id is not null and status in ('reserved', 'issued', 'refunded');

create function public.bp_ticket_replace_order(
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
  select coalesce(sum(o.quantity), 0) into allocated from public.bp_event_ticket_orders o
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

revoke all on function public.bp_ticket_replace_order(text, uuid, uuid, text, text, integer, integer, text, text)
  from public, anon, authenticated;
grant execute on function public.bp_ticket_replace_order(text, uuid, uuid, text, text, integer, integer, text, text)
  to service_role;

commit;
