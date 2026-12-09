begin;

create table if not exists public.admin_portal_audit_logs (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  admin_id text,
  admin_email text not null default '',
  admin_name text,
  admin_role text,
  action text not null,
  area text not null,
  route text,
  method text,
  status text not null,
  risk_level text not null,
  target_type text,
  target_id text,
  target_label text,
  ip_address text,
  user_agent text,
  referrer text,
  metadata jsonb not null default '{}'::jsonb
);

alter table public.admin_portal_audit_logs enable row level security;
revoke all on table public.admin_portal_audit_logs from public, anon, authenticated, service_role;
grant insert on table public.admin_portal_audit_logs to service_role;

notify pgrst, 'reload schema';

commit;
