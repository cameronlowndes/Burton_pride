import { redirect } from "next/navigation";
import { ModerationAccessError, requireSecureAdmin } from "@/lib/moderation/access";
import AdminUsersClient from "./AdminUsersClient";

export const dynamic = "force-dynamic";

export default async function AdminUsersPage() {
  const admin = await requireSecureAdmin().catch((error: unknown) => {
    if (error instanceof ModerationAccessError && error.status !== 503) return null;
    throw error;
  });

  if (admin?.role !== "main_admin") {
    redirect("/Admin/Dashboard");
  }

  return <AdminUsersClient />;
}
