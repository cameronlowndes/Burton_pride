begin;

create table public.event_application_forms (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.burton_pride_events(id) on delete restrict,
  draft jsonb not null check (jsonb_typeof(draft) = 'object'),
  published_schema jsonb check (jsonb_typeof(published_schema) = 'object'),
  status text not null default 'draft' check (status in ('draft', 'published', 'closed')),
  revision integer not null default 1,
  published_version integer not null default 0,
  has_unpublished_changes boolean generated always as (draft is distinct from published_schema) stored,
  created_by text not null,
  updated_by text not null,
  updated_at timestamptz not null default now(),
  check (
    (status = 'draft' and published_schema is null and published_version = 0)
    or (status in ('published', 'closed') and published_schema is not null and published_version > 0)
  )
);

create index event_application_forms_event_idx
  on public.event_application_forms(event_id, updated_at desc, id desc);

create table public.event_application_responses (
  form_id uuid not null references public.event_application_forms(id) on delete restrict,
  id uuid not null,
  form_version integer not null check (form_version > 0),
  form_snapshot jsonb not null check (jsonb_typeof(form_snapshot) = 'object'),
  answers jsonb not null check (jsonb_typeof(answers) = 'object'),
  submitted_at timestamptz not null default now(),
  primary key (form_id, id)
);

create index event_application_responses_form_idx
  on public.event_application_responses(form_id, submitted_at desc, id desc);

alter table public.event_application_forms enable row level security;
alter table public.event_application_responses enable row level security;
revoke all on public.event_application_forms, public.event_application_responses from public, anon, authenticated;
grant select, insert, update on public.event_application_forms to service_role;
grant select, insert on public.event_application_responses to service_role;

create function public.save_event_application_form(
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
  if p_action = 'publish' and coalesce(jsonb_array_length(p_draft->'fields'), 0) = 0 then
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

create function public.submit_event_application_form(
  p_form_id uuid, p_version integer, p_submission_id uuid, p_answers jsonb
) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  target_event public.burton_pride_events%rowtype;
  target_form public.event_application_forms%rowtype;
  previous public.event_application_responses%rowtype;
begin
  select e.* into target_event from public.burton_pride_events e
    join public.event_application_forms f on f.event_id = e.id where f.id = p_form_id for share of e;
  if not found then
    return jsonb_build_object('code', 'unavailable');
  end if;

  -- Serialize only retries for this reference, then check the live version under a row lock.
  perform pg_advisory_xact_lock(hashtext(p_form_id::text), hashtext(p_submission_id::text));
  select * into previous from public.event_application_responses where form_id = p_form_id and id = p_submission_id;
  if found then
    if previous.form_version = p_version and previous.answers = p_answers then
      return jsonb_build_object('id', previous.id);
    end if;
    return jsonb_build_object('code', 'reference_conflict');
  end if;

  select * into target_form from public.event_application_forms where id = p_form_id for share;
  if not found or target_event.is_archived is true or target_event.is_active is distinct from true
    or target_event.is_locked is true or target_form.status <> 'published' then
    return jsonb_build_object('code', 'unavailable');
  end if;
  if target_form.published_version is distinct from p_version then
    return jsonb_build_object('code', 'stale');
  end if;

  insert into public.event_application_responses(form_id, id, form_version, form_snapshot, answers)
    values (p_form_id, p_submission_id, p_version, target_form.published_schema, p_answers);
  return jsonb_build_object('id', p_submission_id);
end;
$$;

revoke execute on function public.save_event_application_form(uuid, uuid, integer, text, jsonb, text)
  from public, anon, authenticated;
revoke execute on function public.submit_event_application_form(uuid, integer, uuid, jsonb)
  from public, anon, authenticated;
grant execute on function public.save_event_application_form(uuid, uuid, integer, text, jsonb, text) to service_role;
grant execute on function public.submit_event_application_form(uuid, integer, uuid, jsonb) to service_role;

notify pgrst, 'reload schema';
commit;
