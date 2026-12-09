import { EVENT_HUB_PATH } from "@/lib/event-hub-app/paths";
import type { Metadata } from "next";
import Link from "next/link";
import { getCurrentAdminPermissions } from "@/lib/adminPermissions";
import { canManageWebsiteEvents } from "@/lib/event-hub-app/website-events-access";
import WebsiteEventsClient from "../../components/event-hub/WebsiteEventsClient";

export const metadata: Metadata = {
  title: "Website Events",
};

export default async function WebsiteEventsPage() {
  const admin = await getCurrentAdminPermissions();

  if (!canManageWebsiteEvents(admin)) {
    return (
      <section className="p-6 text-white">
        <h1 className="text-2xl font-extrabold">Website Events</h1>
        <p className="mt-2 text-white/75">You need permission to manage events in Event Hub.</p>
        <Link href={EVENT_HUB_PATH} className="mt-4 inline-block underline">
          Back to Event Hub
        </Link>
      </section>
    );
  }

  return <WebsiteEventsClient />;
}
