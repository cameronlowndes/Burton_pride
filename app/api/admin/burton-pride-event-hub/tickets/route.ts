import { z } from "zod";
import { createAdminAuditLog } from "@/lib/admin/audit-log";
import { publicTicketsPath } from "@/lib/event-hub-app/ticketing/paths";
import { pendingCancellations, processTicketCancellations } from "@/lib/event-hub-app/ticketing/cancellation";
import { getTicketAccess } from "@/lib/event-hub-app/ticketing/access";
import { supabaseAdmin as db } from "@/lib/supabase/supabaseAdmin";
import {
  buyerSchema, createPaidTicketCheckout, emailTickets, eventIdSchema, getOrder, getVenueEvent, orderIdSchema, placeTicketOrder,
  readTicketBody, readTicketState, refreshTicketSession, response, siteOrigin, syncTicketSession, ticketEmailSetupError, ticketFailure, ticketStripeSetupError,
} from "@/lib/event-hub-app/ticketing/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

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
        settings: null, orders: [], total: 0, pendingCancellations: 0,
        inventory: { issued: 0, reserved: 0, gross_pence: 0, checked_in: 0 },
      });
    }
    const page = Math.max(0, Math.min(Number(params.get("page")) || 0, 5_000)) | 0;
    const email = z.email().safeParse(params.get("email")?.trim().toLowerCase());
    let query = db.from("bp_event_ticket_orders")
      .select("id,buyer_name,buyer_email,quantity,status,unit_pence,email_sent_at,contact_revision,created_at,issued_by,replaces_order_id,cancellation_requested_at,cancelled_quantity,tickets:bp_event_tickets(code,number,checked_in_at,cancellation_requested_at,cancelled_at)", { count: "exact" })
      .eq("event_id", eventId.data);
    if (email.success) query = query.eq("buyer_email", email.data);
    const [state, orders, pending] = await Promise.all([
      readTicketState(eventId.data),
      query.order("created_at", { ascending: false }).order("id").range(page * 40, page * 40 + 39),
      pendingCancellations(eventId.data),
    ]);
    if (orders.error) throw orders.error;
    if (!state.event) return response({ error: "Event not found." }, 404);
    return response({ ...state, orders: orders.data, total: orders.count ?? 0, pendingCancellations: pending });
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
  buyerSchema.extend({
    action: z.literal("replace_paid"),
    order: orderIdSchema,
    price: z.number().int().refine((value) => value === 0 || value >= 30 && value <= 1_000_000),
    startedAt: z.number().int(),
  }),
  buyerSchema.pick({ name: true, email: true }).extend({
    action: z.literal("edit_contact"), order: orderIdSchema, revision: orderIdSchema.nullable(),
    quantity: z.number().int().min(1).max(10).optional(),
  }),
  z.object({ action: z.literal("cancel_ticket"), order: orderIdSchema, ticket: orderIdSchema, confirmation: z.literal("DELETE") }),
  z.object({ action: z.literal("cancel_order"), order: orderIdSchema, confirmation: z.literal("DELETE") }),
  z.object({ action: z.literal("cancel_all"), confirmation: z.literal("DELETE") }),
  z.object({ action: z.literal("process_cancellations") }),
  z.object({ action: z.literal("restore_requirement") }),
  z.object({ action: z.literal("check_in"), code: orderIdSchema }),
  z.object({ action: z.enum(["retry", "resend"]), order: orderIdSchema }),
]).and(z.object({ event: eventIdSchema }));

export async function POST(request: Request) {
  const { admin, manage, checkIn } = await getTicketAccess();
  if (!admin || !checkIn) return response({ error: "Ticket Hub access is required." }, admin ? 403 : 401);
  try {
    const body = await readTicketBody(request);
    const cancellation = z.object({ action: z.enum(["cancel_ticket", "cancel_order", "cancel_all"]), confirmation: z.unknown() }).safeParse(body);
    if (cancellation.success && cancellation.data.confirmation !== "DELETE") {
      return response({ error: "Type DELETE exactly to confirm cancellation." }, 400);
    }
    const parsed = actionSchema.safeParse(body);
    if (!parsed.success) return response({ error: "Check the ticket details and try again. Paid tickets must cost at least £0.30." }, 400);
    const fields = parsed.data;
    if (fields.action !== "check_in" && !manage) return response({ error: "Manage event tickets permission is required." }, 403);
    if (fields.action === "cancel_ticket") {
      const { data: status, error } = await db.rpc("bp_ticket_request_single_cancel", {
        p_event: fields.event, p_order: fields.order, p_ticket: fields.ticket, p_actor: admin.id,
      });
      if (error) throw error;
      await createAdminAuditLog({
        adminId: admin.id, adminEmail: admin.email, adminRole: admin.role,
        action: "event_ticket_cancellation_requested", area: "event_hub", status: "success",
        targetType: "website_event", targetId: fields.event, metadata: { orderId: fields.order },
      });
      const result = await processTicketCancellations(fields.event, fields.order);
      return response({ ...result, message: status === "cancelled"
        ? "Ticket cancelled. Its QR code is invalid."
        : "Ticket cancelled. Check the order below for its refund status." });
    }
    if (fields.action === "cancel_order" || fields.action === "cancel_all") {
      const orderId = fields.action === "cancel_order" ? fields.order : null;
      const { data: requested, error } = await db.rpc("bp_ticket_request_cancellation", {
        p_event: fields.event, p_order: orderId, p_actor: admin.id,
      });
      if (error) throw error;

      await createAdminAuditLog({
        adminId: admin.id, adminEmail: admin.email, adminRole: admin.role,
        action: orderId ? "ticket_order_cancellation_requested" : "event_ticket_requirement_removed",
        riskLevel: orderId ? "medium" : "high", area: "event_hub", status: "success", targetType: "website_event", targetId: fields.event,
        metadata: { orderId, ordersRequested: requested },
      });
      const result = await processTicketCancellations(fields.event, orderId);
      const order = orderId ? await getOrder(orderId, fields.event) : null;
      const message = order
        ? order.status === "refunded" ? "Order cancelled. Stripe confirmed the refund."
          : order.status === "cancelled" ? "Order cancelled. Its tickets are invalid."
            : order.status === "expired" ? "This checkout already expired." : "Cancellation requested. Its tickets are invalid while Stripe is checked."
        : result.pending ? "Ticket requirement removed. Stripe cancellations are in progress."
          : "Ticket requirement removed. All active orders have been cancelled.";
      return response({ ...result, message });
    }
    if (fields.action === "process_cancellations") {
      const result = await processTicketCancellations(fields.event);
      return response({ ...result, message: result.pending
        ? "Checking Stripe for outstanding cancellations." : "All requested ticket cancellations are complete." });
    }
    if (fields.action === "restore_requirement") {
      const { error } = await db.rpc("bp_ticket_restore_requirement", { p_event: fields.event, p_actor: admin.id });
      if (error) throw error;
      return response({ message: "Ticket requirement restored. Review the price and capacity before opening bookings." });
    }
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

    if (fields.action === "edit_contact") {
      const { data, error } = await db.rpc("bp_ticket_edit_order", {
        p_event: fields.event, p_order: fields.order, p_revision: fields.revision,
        p_name: fields.name, p_email: fields.email, p_quantity: fields.quantity ?? null,
      });
      if (error) throw error;
      const changes = data as { changedName: boolean; changedEmail: boolean; changedQuantity: boolean };
      if (!changes.changedName && !changes.changedEmail && !changes.changedQuantity) {
        return response({ message: "Ticket details are already up to date." });
      }

      await createAdminAuditLog({
        adminId: admin.id, adminEmail: admin.email, adminRole: admin.role,
        action: "ticket_order_details_updated", area: "event_hub", status: "success",
        targetType: "website_event", targetId: fields.event,
        metadata: changes,
      });
      return response({ message: changes.changedEmail || changes.changedQuantity
        ? "Ticket details saved. Use Send tickets to email the updated tickets."
        : "Ticket details saved." });
    }

    const order = await getOrder(fields.order, fields.event);
    if (!order) return response({ error: "Order not found." }, 404);
    if (fields.action === "replace_paid") {
      if (order.status !== "refunded" || !order.checkout_session) {
        return response({ error: "Cancel the whole order in Ticket Hub and wait for Stripe to confirm the full refund first." }, 409);
      }
      const bookingPath = `${publicTicketsPath(fields.event)}?order=${fields.requestId}`;
      const existing = await getOrder(fields.requestId, fields.event);
      if (existing) {
        if (existing.replaces_order_id !== order.id || existing.buyer_email !== fields.email
          || existing.buyer_name !== fields.name || existing.quantity !== fields.quantity || existing.unit_pence !== fields.price
          || (existing.status !== "reserved" && existing.status !== "issued")) {
          return response({ error: "That booking attempt has already been used. Start a new replacement." }, 409);
        }
        return response({ message: "Replacement already created. Open it from Orders.", bookingPath });
      }
      if (Math.abs(Date.now() - fields.startedAt) > 5 * 60_000) {
        return response({ error: "This attempt timed out. Close the form and start a new replacement." }, 409);
      }
      const event = await getVenueEvent(fields.event);
      if (!event || Date.parse(event.start_at) <= Date.now()) {
        return response({ error: "This event has already started or is unavailable." }, 409);
      }
      let sessionId: string | null = null;
      if (fields.price > 0) {
        const setupError = ticketEmailSetupError() || ticketStripeSetupError();
        if (setupError) return response({ error: setupError }, 503);

        // The new link stays private until the database has reserved its capacity.
        const session = await createPaidTicketCheckout({
          booking: fields, eventId: fields.event, title: event.title,
          unitPence: fields.price, bookingUrl: `${siteOrigin()}${bookingPath}`, startedAt: fields.startedAt,
        });
        if (session.status !== "open") {
          return response({ error: "That payment session has closed. Start a new replacement." }, 409);
        }
        sessionId = session.id;
      }
      const { error } = await db.rpc("bp_ticket_replace_order", {
        p_event: fields.event, p_original: order.id, p_id: fields.requestId,
        p_name: fields.name, p_email: fields.email, p_quantity: fields.quantity,
        p_unit_pence: fields.price, p_session: sessionId, p_actor: admin.id,
      });
      if (error) throw error;
      await createAdminAuditLog({
        adminId: admin.id, adminEmail: admin.email, adminRole: admin.role,
        action: "ticket_order_replacement_created", area: "event_hub", status: "success",
        targetType: "website_event", targetId: fields.event,
        metadata: { quantity: fields.quantity, unitPence: fields.price },
      });
      return response({
        message: sessionId ? "Replacement reserved. Share the payment page with the guest."
          : "Free replacement tickets issued. Use Send tickets to email them.",
        bookingPath,
      });
    }

    if (order.cancellation_requested_at) {
      return response({ error: "This order was marked for cancellation. Use the cancellation controls to check Stripe." }, 409);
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
