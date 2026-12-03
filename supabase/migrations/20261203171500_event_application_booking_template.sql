begin;

alter table public.event_vendor_applications
  add column builder_form_id uuid references public.event_application_forms(id) on delete restrict,
  add column builder_form_version integer,
  add constraint event_vendor_applications_builder_source_check
    check (
      (builder_form_id is null and builder_form_version is null)
      or (builder_form_id is not null and builder_form_version is not null and builder_form_version > 0)
    );

create index event_vendor_applications_builder_form_idx
  on public.event_vendor_applications(builder_form_id, created_at desc, id desc)
  where builder_form_id is not null;

create or replace function public.save_event_application_form(
  p_event_id uuid, p_form_id uuid, p_revision integer, p_action text, p_draft jsonb, p_actor text
) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  target_event public.burton_pride_events%rowtype;
  target_form public.event_application_forms%rowtype;
begin
  select * into target_event from public.burton_pride_events where id = p_event_id for share;
  if not found or target_event.is_active is distinct from true
    or target_event.is_locked is true or target_event.is_archived is true then
    return jsonb_build_object('code', 'event_unavailable');
  end if;

  if p_action = 'create' then
    insert into public.event_application_forms(id, event_id, draft, created_by, updated_by)
    values (p_form_id, p_event_id, p_draft, p_actor, p_actor)
    on conflict (id) do nothing
    returning * into target_form;
    if not found then
      select * into target_form from public.event_application_forms
        where id = p_form_id and event_id = p_event_id and created_by = p_actor;
      if not found or target_form.draft is distinct from p_draft then
        return jsonb_build_object('code', 'stale');
      end if;
    end if;
    return jsonb_build_object('form', to_jsonb(target_form));
  end if;

  select * into target_form from public.event_application_forms
    where id = p_form_id and event_id = p_event_id for update;
  if not found then
    return jsonb_build_object('code', 'not_found');
  end if;
  if target_form.revision is distinct from p_revision then
    return jsonb_build_object('code', 'stale');
  end if;
  if p_action in ('save', 'publish') and (target_form.draft->>'kind') is distinct from (p_draft->>'kind') then
    return jsonb_build_object('code', 'kind_conflict');
  end if;
  if p_action = 'publish' and p_draft->>'kind' is distinct from 'stalls_vendors'
    and coalesce(jsonb_array_length(p_draft->'fields'), 0) = 0 then
    return jsonb_build_object('code', 'empty');
  end if;
  if p_action = 'close' and target_form.status <> 'published' then
    return jsonb_build_object('code', 'stale');
  end if;
  if p_action not in ('save', 'publish', 'close') or p_action is null then
    return jsonb_build_object('code', 'invalid');
  end if;

  update public.event_application_forms
    set draft = case when p_action = 'close' then draft else p_draft end,
        status = case p_action when 'publish' then 'published' when 'close' then 'closed' else status end,
        published_schema = case when p_action = 'publish' then p_draft else published_schema end,
        published_version = published_version + case when p_action = 'publish' then 1 else 0 end,
        revision = revision + 1,
        updated_by = p_actor,
        updated_at = now()
    where id = target_form.id returning * into target_form;
  return jsonb_build_object('form', to_jsonb(target_form));
end;
$$;

create function public.check_event_vendor_builder_source()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  target_event public.burton_pride_events%rowtype;
begin
  if new.builder_form_id is null then
    return new;
  end if;

  -- Follow the same lock order as the builder's save and publish function.
  select * into target_event from public.burton_pride_events where id = new.event_id for share;
  if not found or target_event.is_active is distinct from true
    or target_event.is_locked is true or target_event.is_archived is true then
    raise exception using errcode = 'P4030', message = 'The booking form is no longer accepting applications.';
  end if;

  perform 1 from public.event_application_forms
    where id = new.builder_form_id and event_id = new.event_id
      and status = 'published' and published_version = new.builder_form_version
      and published_schema->>'kind' = 'stalls_vendors'
    for share;
  if not found then
    raise exception using errcode = 'P4030', message = 'The booking form has changed or is closed.';
  end if;
  return new;
end;
$$;

create trigger event_vendor_applications_check_builder_source
  before insert or update of builder_form_id, builder_form_version, event_id
  on public.event_vendor_applications
  for each row execute function public.check_event_vendor_builder_source();

revoke execute on function public.check_event_vendor_builder_source() from public, anon, authenticated;
notify pgrst, 'reload schema';
commit;
