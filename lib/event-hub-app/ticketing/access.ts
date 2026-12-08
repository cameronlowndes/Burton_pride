import "server-only";

import { getCurrentAdminPermissions, type CurrentAdminWithPermissions } from "@/lib/adminPermissions";
import { canManageWebsiteEvents } from "@/lib/event-hub-app/website-events-access";
import { supabaseAdmin as db } from "@/lib/supabase/supabaseAdmin";

export async function getTicketAccess(currentAdmin?: CurrentAdminWithPermissions | null) {
  const admin = currentAdmin === undefined ? await getCurrentAdminPermissions() : currentAdmin;
  if (!admin) return { admin: null, manage: false, checkIn: false };
  if (admin.role === "main_admin") return { admin, manage: true, checkIn: true };

  // Settings > Users writes these grants to the trusted admin_users permission map.
  const { data, error } = await db.from("admin_users").select("permissions").eq("id", admin.id).single();
  if (error) {
    const manage = canManageWebsiteEvents(admin);
    return { admin, manage, checkIn: manage };
  }
  const configured: unknown = data?.permissions;
  const grants = (key: string) => Array.isArray(configured)
    ? configured.includes(key)
    : Boolean(configured && typeof configured === "object" && (configured as Record<string, unknown>)[key] === true);
  const canViewHub = grants("event_hub:view") || admin.permissionKeys.includes("event_hub:view");
  const manage = canViewHub && (grants("event_hub:tickets:manage") || canManageWebsiteEvents(admin));
  return { admin, manage, checkIn: manage || canViewHub && grants("event_hub:tickets:check_in") };
}
