import type { Metadata } from "next";
import { getTicketAccess } from "@/lib/event-hub-app/ticketing/access";
import { canManageWebsiteEvents } from "@/lib/event-hub-app/website-events-access";
import { supabaseAdmin as db } from "@/lib/supabase/supabaseAdmin";
import TicketHubClient from "../../components/event-hub/TicketHubClient";

export const metadata: Metadata = { title: "Ticket Hub" };
export const dynamic = "force-dynamic";

export default async function TicketHubPage({ searchParams }: { searchParams: Promise<{ event?: string }> }) {
  const { admin, manage, checkIn } = await getTicketAccess();
  if (!checkIn) {
    return <section className="p-6"><h1 className="text-2xl font-bold">Ticket Hub</h1><p>You need View Event Hub and a ticket permission.</p></section>;
  }
  const { event } = await searchParams;
  const { data, error } = await db.from("events").select("id,title,start_at").order("start_at", { ascending: false }).limit(300);
  if (error) return <section className="p-6"><h1 className="text-2xl font-bold">Ticket Hub</h1><p>The event list could not be loaded.</p></section>;
  return <TicketHubClient canManage={manage} canManageWebsiteEvents={canManageWebsiteEvents(admin)} events={data ?? []} initialEvent={typeof event === "string" ? event : ""} />;
}
