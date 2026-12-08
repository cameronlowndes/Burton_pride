import "server-only";

import { NextResponse } from "next/server";
import { getCurrentAdminPermissions } from "@/lib/adminPermissions";

type Admin = Awaited<ReturnType<typeof getCurrentAdminPermissions>>;

export function canManageWebsiteEvents(admin: Admin) {
  return Boolean(
    admin?.permissionKeys.includes("event_hub:view") &&
    admin.permissionKeys.includes("event_hub:events:manage")
  );
}

export async function denyWebsiteEventsAccess() {
  const admin = await getCurrentAdminPermissions();

  if (!admin) {
    return NextResponse.json({ error: "Sign in to manage website events." }, { status: 401 });
  }

  if (!canManageWebsiteEvents(admin)) {
    return NextResponse.json(
      { error: "You do not have permission to manage website events." },
      { status: 403 },
    );
  }

  return null;
}
