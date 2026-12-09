begin;

-- Removing an unused complimentary place invalidates its old code.
grant delete on public.bp_event_tickets to service_role;

create function public.bp_ticket_edit_order(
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
      select coalesce(sum(o.quantity), 0) into allocated from public.bp_event_ticket_orders o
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

revoke all on function public.bp_ticket_edit_order(text, uuid, uuid, text, text, integer)
  from public, anon, authenticated;
grant execute on function public.bp_ticket_edit_order(text, uuid, uuid, text, text, integer)
  to service_role;

commit;
