import type { Metadata } from "next";
import Link from "next/link";
import { supabaseAdmin } from "@/lib/supabase/supabaseAdmin";
import { eventIdSchema, orderIdSchema, readTicketState } from "@/lib/event-hub-app/ticketing/server";
import TicketBookingClient from "./TicketBookingClient";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Burton Pride Event Tickets",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

// Existing ticket emails and Stripe return links use the stable event ID.
const legacyId = /^(?:[0-9]+|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;

async function resolveEventId(segment: string) {
  if (legacyId.test(segment)) return segment;
  const { data, error } = await supabaseAdmin.from("events")
    .select("id").eq("slug", segment).maybeSingle();
  if (error) throw error;
  return data ? String(data.id) : null;
}

export default async function TicketBookingPage({ params, searchParams }: {
  params: Promise<{ eventId: string }>;
  searchParams: Promise<{ order?: string }>;
}) {
  const [{ eventId: segment }, { order: orderParam }] = await Promise.all([params, searchParams]);
  const eventRef = eventIdSchema.safeParse(segment);
  if (!eventRef.success) return <Unavailable />;

  const order = orderIdSchema.safeParse(orderParam);
  if (orderParam !== undefined && !order.success) return <Unavailable />;

  try {
    const eventId = await resolveEventId(eventRef.data);
    if (!eventId) return <Unavailable />;
    if (order.success) return <TicketBookingClient eventId={eventId} orderId={order.data} event={null} />;

    const { event, settings, inventory } = await readTicketState(eventId);
    if (!settings || !event?.is_published) return <Unavailable />;
    const available = Math.max(0, settings.capacity - inventory.issued - inventory.reserved);
    const open = settings.sales_open && Date.parse(event.start_at) > Date.now()
      && (!event.repeat_rule || event.repeat_rule === "none");
    return <TicketBookingClient eventId={eventId} orderId={null} event={{
      title: event.title,
      startsAt: event.start_at,
      location: event.location,
      description: event.description,
      unitPence: settings.unit_pence,
      available: open ? available : 0,
      salesStatus: !open ? "closed" : available === 0 ? "sold_out" : "open",
    }} />;
  } catch (error) {
    console.error("Ticket booking page could not load", error && typeof error === "object" && "code" in error ? error.code : "unexpected_error");
    return <Unavailable />;
  }
}

function Unavailable() {
  return <main className="mx-auto min-h-[60vh] max-w-xl px-5 pb-12 pt-32">
    <div className="rounded-2xl bg-slate-950 p-6 text-white">
      <h1 className="text-2xl font-extrabold">Tickets unavailable</h1>
      <p className="my-3">This booking page is currently unavailable.</p>
      <Link href="/events#events" className="underline">Back to events</Link>
    </div>
  </main>;
}
