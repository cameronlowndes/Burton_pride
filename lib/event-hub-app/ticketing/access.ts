import "server-only";

import { getCurrentAdminPermissions, type CurrentAdminWithPermissions } from "@/lib/adminPermissions";
import { supabaseAdmin as db } from "@/lib/supabase/supabaseAdmin";

export async function getTicketAccess(currentAdmin?: CurrentAdminWithPermissions | null) {
  const admin = currentAdmin === undefined ? await getCurrentAdminPermissions() : currentAdmin;
  if (!admin?.is_active) return { admin: null, manage: false, checkIn: false };
  if (admin.role === "main_admin") return { admin, manage: true, checkIn: true };

  // The Users editor stores these grants in admin_users.permissions. Read them
  // from the database on each request so revocation takes effect immediately.
  const { data, error } = await db.from("admin_users").select("permissions").eq("id", admin.id).eq("is_active", true).maybeSingle();
  if (error || !data) return { admin, manage: false, checkIn: false };

  const permissions: unknown = data.permissions;
  const map = permissions && typeof permissions === "object" && !Array.isArray(permissions)
    ? permissions as Record<string, unknown>
    : null;
  const grants = (key: string) => Array.isArray(permissions)
    ? permissions.includes(key)
    : map?.[key] === true;
  const canViewHub = map && Object.hasOwn(map, "event_hub:view")
    ? grants("event_hub:view")
    : grants("event_hub:view") || admin.permissionKeys.includes("event_hub:view");

  const manage = canViewHub && grants("event_hub:tickets:manage");
  const checkIn = manage || (canViewHub && grants("event_hub:tickets:check_in"));
  return { admin, manage, checkIn };
}
