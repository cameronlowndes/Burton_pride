import type { Metadata } from "next";
import ApplicationBuilder from "../../components/event-hub/ApplicationBuilder";
import { applicationFormsAccess } from "@/lib/event-hub-app/application-forms/server";
import { supabaseAdmin } from "@/lib/supabase/supabaseAdmin";

export const metadata: Metadata = { title: "Application Builder" };

export default async function ApplicationBuilderPage({
  searchParams,
}: {
  searchParams: Promise<{ eventId?: string }>;
}) {
  const { canView, canManage } = await applicationFormsAccess();
  if (!canView) return <p className="p-6">You do not have permission to view Event Hub applications.</p>;

  const { eventId } = await searchParams;
  const { data: events, error } = await supabaseAdmin.from("burton_pride_events")
    .select("id, event_name, event_year, is_active, is_locked, is_archived")
    .order("event_year", { ascending: false }).order("event_name");
  if (error) {
    console.error("Event Hub Application Builder event lookup failed", { code: error.code });
    return <p className="p-6">The event list could not be loaded. Refresh the page to try again.</p>;
  }

  const active = events.find((event) => event.is_active && !event.is_archived);
  const event = events.find(({ id }) => id === eventId) ?? active ?? events[0];
  if (!event) return <p className="p-6">Create an event in Event Management to open the builder.</p>;

  return (
    <ApplicationBuilder key={event.id} eventId={event.id}
      events={events.map((item) => ({
        id: item.id, label: `${item.event_name} · ${item.event_year}${item.id === active?.id ? " (active)" : ""}`,
      }))}
      canManage={canManage} locked={Boolean(event.is_locked)} active={event.id === active?.id} />
  );
}
