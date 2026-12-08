import { supabaseAdmin as db } from "@/lib/supabase/supabaseAdmin";
import { publicTicketsPath } from "@/lib/event-hub-app/ticketing/paths";
import {
  buyerSchema, emailReady, emailTickets, eventIdSchema, getOrder, getDisplayTickets, limitBooking,
  matchesBuyer, orderIdSchema, placeTicketOrder, readTicketBody, readTicketState, response, siteOrigin,
  refreshTicketSession, stripeClient, syncTicketSession, TicketError, ticketFailure, type TicketOrder,
} from "@/lib/event-hub-app/ticketing/server";
import { z } from "zod";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type Context = { params: Promise<{ eventId: string }> };

export async function GET(request: Request, { params }: Context) {
  try {
    const event = eventIdSchema.safeParse((await params).eventId);
    const order = orderIdSchema.safeParse(new URL(request.url).searchParams.get("order"));
    if (!event.success || !order.success) return response({ error: "Booking not found." }, 404);
    const row = await getOrder(order.data, event.data);
    if (!row) return response({ error: "Booking not found." }, 404);
    return response({
      status: row.status,
      title: row.event_title,
      startsAt: row.event_start,
      location: row.event_location,
      emailed: Boolean(row.email_sent_at),
      tickets: row.status === "issued" ? await getDisplayTickets(row.id) : [],
    });
  } catch (error) {
    return ticketFailure(error);
  }
}

const checkoutSchema = buyerSchema.extend({
  startedAt: z.number().int(),
  expectedPrice: z.number().int().min(0).max(1000000),
});

async function resume(order: TicketOrder, bookingUrl: string) {
  if (order.status === "refunded") return response({ url: bookingUrl });
  if (order.status === "expired") throw new TicketError("This booking expired. Start a new booking.");
  if (order.status === "issued") {
    if (!order.email_sent_at) await emailTickets(order);
    return response({ url: bookingUrl });
  }
  const checkout = await refreshTicketSession(order.checkout_session!);
  if (checkout.payment_status === "paid" || checkout.status === "expired") {
    const result = await syncTicketSession(checkout);
    if (result.status === "expired") throw new TicketError("This booking expired. Start a new booking.");
    return response({ url: bookingUrl });
  }
  return response({ url: checkout.url ?? bookingUrl });
}

export async function POST(request: Request, { params }: Context) {
  try {
    const eventId = eventIdSchema.safeParse((await params).eventId);
    const origin = siteOrigin();
    if (request.headers.get("origin") !== origin) return response({ error: "Open checkout from the Burton Pride website." }, 403);
    const body = await readTicketBody(request);
    if (eventId.success) {
      const resumeRequest = z.object({ resumeOrder: orderIdSchema }).safeParse(body);
      if (resumeRequest.success) {
        const order = await getOrder(resumeRequest.data.resumeOrder, eventId.data);
        if (!order?.checkout_session) return response({ error: "Payment booking not found." }, 404);
        await limitBooking(request, order.buyer_email);
        return await resume(order, `${origin}${publicTicketsPath(eventId.data)}?order=${order.id}`);
      }
    }
    const parsed = checkoutSchema.safeParse(body);
    if (!eventId.success || !parsed.success) return response({ error: "Enter your name, email and ticket quantity." }, 400);

    const buyer = parsed.data;
    const eventPath = publicTicketsPath(eventId.data);
    const bookingUrl = `${origin}${eventPath}?order=${buyer.requestId}`;
    const existing = await getOrder(buyer.requestId, eventId.data);
    if (existing) {
      if (!matchesBuyer(existing, buyer)) return response({ error: "Start a new booking with these details." }, 409);
      return await resume(existing, bookingUrl);
    }
    await limitBooking(request, buyer.email);
    if (!emailReady()) throw new TicketError("Ticket booking is currently unavailable.", 503);
    if (Math.abs(Date.now() - buyer.startedAt) > 5 * 60_000) {
      throw new TicketError("This booking attempt timed out. Refresh the page before trying again.");
    }

    const { event, settings, inventory } = await readTicketState(eventId.data);
    if (!event?.is_published || !settings?.sales_open || (event.repeat_rule && event.repeat_rule !== "none")
      || Date.parse(event.start_at) <= Date.now()) throw new TicketError("Bookings are closed for this event.");
    if (settings.unit_pence !== buyer.expectedPrice) throw new TicketError("The ticket price changed. Refresh the page before continuing.");
    if (inventory.issued + inventory.reserved + buyer.quantity > settings.capacity) {
      throw new TicketError("There are too few tickets available.");
    }
    if (settings.unit_pence === 0) {
      const order = await placeTicketOrder(eventId.data, buyer, 0, null, null);
      await emailTickets(order);
      return response({ url: bookingUrl });
    }

    // Prevent multiple open reservations from the same address before creating a Stripe session.
    const duplicate = await db.from("bp_event_ticket_orders").select("id")
      .eq("event_id", eventId.data).eq("buyer_email", buyer.email).eq("status", "reserved").limit(1);
    if (duplicate.error) throw duplicate.error;
    if (duplicate.data.length) {
      const persisted = await getOrder(buyer.requestId, eventId.data);
      if (persisted && matchesBuyer(persisted, buyer)) return await resume(persisted, bookingUrl);
      throw new TicketError("A checkout is already open for this email.");
    }

    const stripe = stripeClient();
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      payment_method_types: ["card"],
      customer_email: buyer.email,
      client_reference_id: buyer.requestId,
      metadata: { purpose: "bp_event_ticket", event_id: eventId.data, order_id: buyer.requestId },
      payment_intent_data: { metadata: { purpose: "bp_event_ticket", event_id: eventId.data, order_id: buyer.requestId } },
      line_items: [{
        quantity: buyer.quantity,
        price_data: { currency: "gbp", unit_amount: settings.unit_pence, product_data: { name: event.title } },
      }],
      success_url: bookingUrl,
      cancel_url: bookingUrl,
      expires_at: Math.floor(buyer.startedAt / 1000) + 40 * 60,
    }, { idempotencyKey: `bp-event-ticket/${buyer.requestId}` });

    if (session.status !== "open" || !session.url) {
      const persisted = await getOrder(buyer.requestId, eventId.data);
      if (persisted && matchesBuyer(persisted, buyer)) return await resume(persisted, bookingUrl);
      throw new TicketError("Start a fresh booking to get a new payment link.");
    }

    // The customer only gets the checkout link after inventory is reserved in Postgres.
    // An unlinked Stripe session expires without having been shown to a customer.
    await placeTicketOrder(eventId.data, buyer, settings.unit_pence, session.id, null);
    return response({ url: session.url });
  } catch (error) {
    return ticketFailure(error);
  }
}
