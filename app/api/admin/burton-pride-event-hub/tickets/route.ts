import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createAdminAuditLog } from "@/lib/admin/audit-log";
import { getTicketAccess } from "@/lib/event-hub-app/ticketing/access";
import { supabaseAdmin as db } from "@/lib/supabase/supabaseAdmin";
import {
  buyerSchema, emailTickets, eventIdSchema, getOrder, getVenueEvent, orderIdSchema, placeTicketOrder,
  readTicketBody, readTicketState, refreshTicketSession, response, syncTicketSession, ticketEmailSetupError, ticketFailure, ticketStripeSetupError,
} from "@/lib/event-hub-app/ticketing/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const { admin, manage, checkIn } = await getTicketAccess();
  if (!checkIn) return response({ error: "Ticket Hub access is required." }, admin ? 403 : 401);
  try {
    const params = new URL(request.url).searchParams;
    const eventId = eventIdSchema.safeParse(params.get("event"));
    if (!eventId.success) return response({ error: "Select an event." }, 400);
    if (!manage) {
      const event = await getVenueEvent(eventId.data);
      if (!event) return response({ error: "Event not found." }, 404);
      return response({
        event: { id: event.id, title: event.title, start_at: event.start_at },
        settings: null, orders: [], total: 0,
        inventory: { issued: 0, reserved: 0, gross_pence: 0, checked_in: 0 },
      });
    }
    const page = Math.max(0, Math.min(Number(params.get("page")) || 0, 5_000)) | 0;
    const email = z.email().safeParse(params.get("email")?.trim().toLowerCase());
    let query = db.from("bp_event_ticket_orders")
      .select("id,buyer_name,buyer_email,quantity,status,unit_pence,email_sent_at,contact_revision,created_at,issued_by", { count: "exact" })
      .eq("event_id", eventId.data);
    if (email.success) query = query.eq("buyer_email", email.data);
    const [state, orders] = await Promise.all([
      readTicketState(eventId.data),
      query.order("created_at", { ascending: false }).order("id").range(page * 40, page * 40 + 39),
    ]);
    if (orders.error) throw orders.error;
    if (!state.event) return response({ error: "Event not found." }, 404);
    return response({ ...state, orders: orders.data, total: orders.count ?? 0 });
  } catch (error) {
    return ticketFailure(error);
  }
}

const actionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("settings"), capacity: z.number().int().min(1).max(100_000),
    price: z.number().int().refine((value) => value === 0 || value >= 30 && value <= 1_000_000),
    open: z.boolean(),
  }),
  buyerSchema.extend({ action: z.literal("issue") }),
  buyerSchema.pick({ name: true, email: true }).extend({
    action: z.literal("edit_contact"), order: orderIdSchema, revision: orderIdSchema.nullable(),
  }),
  z.object({ action: z.literal("check_in"), code: orderIdSchema }),
  z.object({ action: z.enum(["retry", "resend"]), order: orderIdSchema }),
]).and(z.object({ event: eventIdSchema }));

export async function POST(request: Request) {
  const { admin, manage, checkIn } = await getTicketAccess();
  if (!admin || !checkIn) return response({ error: "Ticket Hub access is required." }, admin ? 403 : 401);
  try {
    const parsed = actionSchema.safeParse(await readTicketBody(request));
    if (!parsed.success) return response({ error: "Check the ticket details and try again. Paid tickets must cost at least £0.30." }, 400);
    const fields = parsed.data;
    if (fields.action !== "check_in" && !manage) return response({ error: "Manage event tickets permission is required." }, 403);
    if (fields.action === "settings") {
      if (fields.open) {
        const setupError = ticketEmailSetupError();
        if (setupError) return response({ error: setupError }, 503);
        if (fields.price > 0) {
          const stripeError = ticketStripeSetupError();
          if (stripeError) return response({ error: stripeError }, 503);
        }
      }
      const { error } = await db.rpc("bp_ticket_settings", {
        p_event: fields.event, p_capacity: fields.capacity, p_price: fields.price, p_open: fields.open, p_actor: admin.id,
      });
      if (error) throw error;
      return response({ message: "Ticket settings saved." });
    }
    if (fields.action === "issue") {
      const order = await placeTicketOrder(fields.event, fields, 0, null, admin.id);
      const delivery = await emailTickets(order);
      return response({
        message: delivery.sent ? "Complimentary tickets issued and emailed." : "Complimentary tickets issued. The tickets are available under Open tickets.",
        emailWarning: delivery.sent ? undefined : delivery.message,
        order: order.id,
      });
    }
    if (fields.action === "check_in") {
      const { data, error } = await db.rpc("bp_ticket_check_in", { p_event: fields.event, p_code: fields.code, p_actor: admin.id });
      if (error) throw error;
      if (data !== "checked_in") return response({
        error: data === "already_checked_in" ? "This ticket has already been checked in." : "This code is invalid for the selected event.",
      }, 409);
      return response({ message: "Ticket checked in." });
    }

    const order = await getOrder(fields.order, fields.event);
    if (!order) return response({ error: "Order not found." }, 404);
    if (fields.action === "edit_contact") {
      if (order.status !== "issued") return response({ error: "Only issued orders can be edited." }, 409);
      const revision = order.contact_revision ?? null;
      const conflict = "These ticket details have changed. Close the editor and reopen the order before saving.";
      if (revision !== fields.revision) return response({ error: conflict }, 409);

      const changedEmail = order.buyer_email !== fields.email;
      const changedName = order.buyer_name !== fields.name;
      if (!changedEmail && !changedName) return response({ message: "Ticket details are already up to date." });

      const query = db.from("bp_event_ticket_orders").update({
        buyer_name: fields.name,
        buyer_email: fields.email,
        contact_revision: randomUUID(),
        ...(changedEmail ? { email_sent_at: null } : {}),
      }).eq("event_id", fields.event).eq("id", fields.order).eq("status", "issued");
      const { data, error } = await (revision ? query.eq("contact_revision", revision) : query.is("contact_revision", null))
        .select("id").maybeSingle();
      if (error) throw error;
      if (!data) return response({ error: conflict }, 409);

      await createAdminAuditLog({
        adminId: admin.id, adminEmail: admin.email, adminRole: admin.role,
        action: "ticket_order_contact_updated", area: "event_hub", status: "success",
        targetType: "website_event", targetId: fields.event,
        metadata: { changedName, changedEmail },
      });
      return response({ message: changedEmail
        ? "Ticket details saved. Use Send tickets to email the original QR codes to the updated address."
        : "Ticket details saved." });
    }

    const resend = fields.action === "resend";
    if (resend && order.status !== "issued") {
      return response({ error: "Only issued tickets can be sent again." }, 409);
    }

    if (order.status === "issued" && !order.checkout_session) {
      const delivery = await emailTickets(order, resend);
      return delivery.sent ? response({ message: resend && order.email_sent_at ? "The original tickets were emailed again." : "Ticket email has been sent." }) : response({
        message: "The issued tickets are available under Open tickets.",
        emailWarning: delivery.message,
      });
    }
    if ((order.status !== "reserved" && order.status !== "issued") || !order.checkout_session) {
      return response({ error: "This booking is closed." }, 409);
    }
    const stripeError = ticketStripeSetupError();
    if (stripeError) return response({ error: stripeError }, 503);
    const result = await syncTicketSession(await refreshTicketSession(order.checkout_session), resend);
    if (result.status === "refunded") return response({ message: "Stripe confirmed a full refund. The tickets are no longer valid." });
    if (result.status === "issued") return response({
      message: result.emailed
        ? resend && order.email_sent_at ? "The original tickets were emailed again." : "Payment confirmed and tickets emailed."
        : "Payment confirmed. The issued tickets are available under Open tickets.",
      emailWarning: result.emailError,
    });
    if (result.status === "expired") return response({ message: "Stripe confirmed that checkout expired. The places have been released." });
    return response({ message: "Checkout is still awaiting payment. The places are still reserved." });
  } catch (error) {
    return ticketFailure(error);
  }
}
