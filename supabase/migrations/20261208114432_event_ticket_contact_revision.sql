begin;

alter table public.bp_event_ticket_orders
  add column if not exists contact_revision uuid;

comment on column public.bp_event_ticket_orders.contact_revision is
  'Rotated on contact edits so email retries and concurrent saves stay tied to the correct contact details.';

commit;
