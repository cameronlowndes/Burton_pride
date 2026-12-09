import "server-only";

import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import Stripe from "stripe";
import { Resend } from "resend";
import { z } from "zod";
import { supabaseAdmin as db } from "@/lib/supabase/supabaseAdmin";
import { publicTicketsPath } from "./paths";
import { ticketQrPng } from "./qr";

export const eventIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
export const orderIdSchema = z.uuidv4();
export const buyerSchema = z.object({
  requestId: orderIdSchema,
  name: z.string().trim().min(1).max(100),
  email: z.email().max(254).transform((value) => value.toLowerCase()),
  quantity: z.number().int().min(1).max(10),
});

type Buyer = z.infer<typeof buyerSchema>;
export type TicketOrder = {
  id: string;
  event_id: string;
  event_title: string;
  event_start: string;
  event_location: string | null;
  buyer_name: string;
  buyer_email: string;
  quantity: number;
  unit_pence: number;
  status: "reserved" | "issued" | "expired" | "refunded" | "cancelled";
  cancellation_requested_at: string | null;
  cancelled_quantity: number;
  checkout_session: string | null;
  issued_by: string | null;
  email_sent_at: string | null;
  contact_revision: string | null;
  replaces_order_id: string | null;
  created_at: string;
};

export class TicketError extends Error {
  constructor(message: string, readonly status = 409) { super(message); }
}

const dbMessages: Record<string, string> = {
  TICKET_NUMBER_MISSING: "That ticket is no longer active. Refresh the order and try again.",
  TICKET_ALREADY_USED: "This ticket has already been checked in. The whole order can still be cancelled if needed.",
  TICKETING_DISABLED: "Restore the ticket requirement before opening bookings or issuing tickets.",
  TICKET_CANCELLING: "Cancellation is in progress. Check Stripe and wait for it to finish.",
  bp_ticket_disabled_sales_closed: "Restore the ticket requirement before opening bookings.",
  TICKET_REPLACEMENT_REFUND_REQUIRED: "Stripe must confirm a full refund of the original order before it can be replaced.",
  TICKET_REPLACEMENT_USED: "This order has a checked-in ticket and cannot be replaced.",
  TICKET_REPLACEMENT_EXISTS: "This order already has a replacement. Find it under Orders.",
  TICKET_REPLACEMENT_PRICE: "Enter £0 for free tickets or a paid ticket price of at least £0.30.",
  TICKET_ORDER_MISSING: "Order not found.",
  TICKET_ORDER_NOT_ISSUED: "Only issued orders can be edited.",
  TICKET_ORDER_CHANGED: "These ticket details have changed. Close the editor and reopen the order before saving.",
  TICKET_QUANTITY_INVALID: "Enter between 1 and 10 tickets.",
  TICKET_QUANTITY_COMPLIMENTARY_ONLY: "Quantity can only be changed on complimentary orders issued in Ticket Hub.",
  TICKETS_ALREADY_USED: "There are too few unused tickets to remove. Tickets already checked in must be kept.",
  EVENT_MISSING: "The event could not be found.",
  REPEATING_EVENT: "Create a separate website event for this ticketed date.",
  EVENT_NOT_OPEN: "Public bookings are closed. Publish the event and choose a future start date to open sales.",
  CONFIG_MISSING: "Set up ticket capacity and pricing for this event first.",
  CAPACITY_ALLOCATED: "There are too few available places. Check tickets issued and places held for payment.",
  PRICE_CHANGED: "The ticket price changed. Refresh the booking page before trying again.",
  EXISTING_BOOKING: "A booking already exists for this email. Check your booking confirmation or contact Burton Pride.",
  ORDER_CONFLICT: "This booking request already exists with different details. Start a new booking.",
  EVENT_ENDED: "This event has already ended.",
};

export function response(body: object, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" },
  });
}

export function ticketFailure(error: unknown) {
  if (error instanceof TicketError) return response({ error: error.message }, error.status);
  const code = error && typeof error === "object" && "message" in error ? String(error.message) : "";
  if (code.includes('"bp_ticket_disabled_sales_closed"')) return response({ error: dbMessages.bp_ticket_disabled_sales_closed }, 409);
  if (Object.hasOwn(dbMessages, code)) return response({ error: dbMessages[code] }, code === "EVENT_MISSING" || code === "TICKET_ORDER_MISSING" ? 404 : 409);
  console.error("Ticket Hub operation failed", error && typeof error === "object" && "code" in error ? error.code : "unexpected_error");
  return response({ error: "Ticket Hub could not complete this request. Try again or contact Burton Pride." }, 500);
}

export function siteOrigin() {
  let url: URL;
  try {
    url = new URL(process.env.NEXT_PUBLIC_URL ?? "");
  } catch {
    throw new TicketError("The ticket website address has not been configured.", 503);
  }
  if (url.protocol !== "https:" && !(process.env.NODE_ENV !== "production" && ["localhost", "127.0.0.1"].includes(url.hostname))) {
    throw new TicketError("The ticket website address has not been configured.", 503);
  }
  return url.origin;
}

export async function readTicketBody(request: Request) {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json" || !request.body) {
    throw new TicketError("Send a valid booking form.", 400);
  }
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 8192) {
      await reader.cancel();
      throw new TicketError("The form is too large.", 413);
    }
    text += decoder.decode(value, { stream: true });
  }
  try {
    return JSON.parse(text + decoder.decode()) as unknown;
  } catch {
    throw new TicketError("Send a valid booking form.", 400);
  }
}

export function ticketStripeSetupError() {
  const missing = [
    !process.env.STRIPE_SECRET_KEY?.trim() && "STRIPE_SECRET_KEY",
    !process.env.EVENT_TICKET_STRIPE_WEBHOOK_SECRET?.trim() && "EVENT_TICKET_STRIPE_WEBHOOK_SECRET",
  ].filter(Boolean);
  if (!missing.length) return null;
  return `Add ${missing.join(" and ")} to the server environment to enable paid tickets. Free tickets can open with a price of £0.00.`;
}

export function stripeClient() {
  if (ticketStripeSetupError()) {
    throw new TicketError("Card checkout is unavailable. Contact Burton Pride.", 503);
  }
  return new Stripe(process.env.STRIPE_SECRET_KEY!.trim(), { maxNetworkRetries: 2, timeout: 10_000 });
}

export function createPaidTicketCheckout({
  booking, eventId, title, unitPence, bookingUrl, startedAt,
}: {
  booking: Pick<Buyer, "requestId" | "email" | "quantity">;
  eventId: string;
  title: string;
  unitPence: number;
  bookingUrl: string;
  startedAt: number;
}) {
  const metadata = { purpose: "bp_event_ticket", event_id: eventId, order_id: booking.requestId };
  return stripeClient().checkout.sessions.create({
    mode: "payment",
    payment_method_types: ["card"],
    customer_email: booking.email,
    client_reference_id: booking.requestId,
    metadata,
    payment_intent_data: { metadata },
    line_items: [{
      quantity: booking.quantity,
      price_data: { currency: "gbp", unit_amount: unitPence, product_data: { name: title } },
    }],
    success_url: bookingUrl,
    cancel_url: bookingUrl,
    expires_at: Math.floor(startedAt / 1000) + 40 * 60,
  }, { idempotencyKey: `bp-event-ticket/${booking.requestId}` });
}

function ticketEmailConfig() {
  return {
    apiKey: process.env.RESEND_API_KEY?.trim(),
    from: process.env.EVENT_TICKET_FROM_EMAIL?.trim() || process.env.RESEND_FROM_EMAIL?.trim() || process.env.EMAIL_FROM?.trim(),
  };
}

export function ticketEmailSetupError() {
  const { apiKey, from } = ticketEmailConfig();
  if (!apiKey) return "Set RESEND_API_KEY in the server environment.";
  if (!from) return "Set EVENT_TICKET_FROM_EMAIL to an address on your verified Resend domain.";
  try {
    siteOrigin();
  } catch {
    return "Set NEXT_PUBLIC_URL to your website address, including https://.";
  }
  return null;
}

export function emailReady() {
  return ticketEmailSetupError() === null;
}

type TicketEmailResult = { sent: true } | { sent: false; message: string };

function ticketEmailFailure(stage: string, message: string, provider?: { name: string; statusCode: number | null }): TicketEmailResult {
  // Order links and QR codes are bearer credentials. Keep buyer details and provider payloads out of logs.
  console.error("Ticket Hub email", { stage, providerCode: provider?.name, providerStatus: provider?.statusCode });
  return { sent: false, message };
}

function providerEmailMessage(error: { name: string; statusCode: number | null; message: string }) {
  if (error.name === "invalid_from_address" || /domain .*not verified|verify a domain|only send testing emails/i.test(error.message)) {
    return "Resend rejected the sender. Use an address on a verified Resend domain in EVENT_TICKET_FROM_EMAIL.";
  }
  if (error.statusCode === 401 || /api_key|invalid_permission|invalid_access/.test(error.name) || /api key.*(?:invalid|inactive)/i.test(error.message)) {
    return "Resend rejected the API key. Check that RESEND_API_KEY is active and has sending access to your sender domain.";
  }
  if (error.name === "rate_limit_exceeded" || error.name === "concurrent_idempotent_requests") {
    return "The email service is busy. Wait a moment and use Retry email.";
  }
  if (/quota_exceeded/.test(error.name)) {
    return "The Resend sending limit has been reached. Check your Resend usage before retrying.";
  }
  if (error.name === "invalid_idempotent_request") {
    return "Resend has a conflicting send for this order. Check the order in Resend before retrying.";
  }
  if (/recipient|invalid.*to/i.test(error.message) && error.statusCode === 400) {
    return "Resend rejected the recipient address. Open the tickets and verify the guest’s email address.";
  }
  return "Resend could not send the ticket email. Check the provider error code in the application logs.";
}

export async function getVenueEvent(eventId: string) {
  const result = await db.from("events")
    .select("id,title,description,location,start_at,end_at,is_published,repeat_rule")
    .eq("id", eventId).maybeSingle();
  if (result.error) throw result.error;
  return result.data;
}

export async function readTicketState(eventId: string) {
  const [event, settings, inventory] = await Promise.all([
    getVenueEvent(eventId),
    db.from("bp_event_ticket_settings").select("capacity,unit_pence,sales_open,ticketing_disabled").eq("event_id", eventId).maybeSingle(),
    db.rpc("bp_ticket_inventory", { p_event: eventId }),
  ]);
  if (settings.error) throw settings.error;
  if (inventory.error) throw inventory.error;
  return {
    event,
    settings: settings.data,
    inventory: inventory.data as { issued: number; reserved: number; gross_pence: number; checked_in: number },
  };
}

export async function getOrder(orderId: string, eventId: string): Promise<TicketOrder | null> {
  const { data, error } = await db.from("bp_event_ticket_orders").select("*")
    .eq("id", orderId).eq("event_id", eventId).maybeSingle();
  if (error) throw error;
  return data;
}

export async function getTicketCodes(orderId: string) {
  const { data, error } = await db.from("bp_event_tickets").select("code,number")
    .eq("order_id", orderId).is("cancellation_requested_at", null).order("number");
  if (error) throw error;
  return data as { code: string; number: number }[];
}

export async function placeTicketOrder(
  eventId: string, buyer: Buyer, price: number, sessionId: string | null, adminId: string | null,
) {
  const { data, error } = await db.rpc("bp_ticket_place_order", {
    p_id: buyer.requestId, p_event: eventId, p_name: buyer.name, p_email: buyer.email,
    p_quantity: buyer.quantity, p_price: price, p_session: sessionId, p_actor: adminId,
  });
  if (error) throw error;
  const order = Array.isArray(data) ? data[0] : data;
  if (!order?.id) throw new Error("Ticket order insert did not return a booking.");
  return order as TicketOrder;
}

export async function getDisplayTickets(orderId: string) {
  const tickets = await getTicketCodes(orderId);
  return Promise.all(tickets.map(async (ticket) => ({
    ...ticket,
    qrImage: `data:image/png;base64,${(await ticketQrPng(ticket.code)).toString("base64")}`,
  })));
}

function escapeHtml(value: string) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

export async function emailTickets(order: TicketOrder, resend = false): Promise<TicketEmailResult> {
  if (order.status !== "issued" || order.cancellation_requested_at) return { sent: false, message: "This booking does not have active tickets." };
  const lastSent = order.email_sent_at;
  if (lastSent && !resend) return { sent: true };

  const lastSentAt = lastSent ? Date.parse(lastSent) : null;
  if (lastSentAt !== null && Date.now() - lastSentAt < 60_000) {
    return { sent: false, message: "These tickets were emailed less than a minute ago. Wait a minute before sending again." };
  }

  // Concurrent retries of the same resend share a key until its successful send is recorded.
  const revision = order.contact_revision ?? null;
  const contactKey = revision ? `/${revision}` : "";
  const idempotencyKey = lastSentAt === null
    ? `event-tickets-qr/${order.id}${contactKey}`
    : `event-tickets-resend/${order.id}/${lastSentAt}${contactKey}`;
  const config = ticketEmailConfig();
  const setupError = ticketEmailSetupError();
  if (setupError) return ticketEmailFailure("configuration", setupError);
  let stage = "prepare_tickets";
  try {
    const codes = await getTicketCodes(order.id);
    const link = `${siteOrigin()}${publicTicketsPath(order.event_id)}?order=${order.id}`;
    const when = new Date(order.event_start).toLocaleString("en-GB", {
      dateStyle: "full", timeStyle: "short", timeZone: "Europe/London",
    });
    const attachments = await Promise.all(codes.map(async ({ number, code }) => ({
      filename: `burton-pride-ticket-${number}.png`,
      content: await ticketQrPng(code),
      contentType: "image/png",
      contentId: `event-ticket-${number}`,
    })));
    const ticketCards = codes.map(({ number, code }) => `
      <tr><td style="padding:0 0 14px">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0"
          style="border:1px solid #ddd5ec;border-radius:14px;background-color:#ffffff">
          <tr><td align="center" style="padding:20px 12px;color:#201734">
            <h2 style="margin:0 0 6px;font-size:18px;line-height:24px">Ticket ${number}</h2>
            <img src="cid:event-ticket-${number}" alt="Door check-in QR code for ticket ${number}"
              width="224" height="224"
              style="display:block;width:224px;max-width:100%;height:auto;margin:0 auto;background-color:#ffffff;color:#201734">
            <p style="margin:6px 0 4px;font-size:13px;line-height:20px;color:#514667">Manual check-in code</p>
            <code style="font-family:monospace;font-size:14px;color:#201734;word-break:break-all">${escapeHtml(code)}</code>
          </td></tr>
        </table>
      </td></tr>`).join("");
    const location = order.event_location
      ? `<p style="margin:6px 0 0">${escapeHtml(order.event_location)}</p>`
      : "";
    const html = `<!doctype html>
<html lang="en-GB">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Your Burton Pride event tickets</title>
</head>
<body style="margin:0;padding:0;background-color:#f5f1fa;color:#201734">
  <div style="display:none;max-height:0;overflow:hidden;mso-hide:all">Your booking is confirmed. Your QR tickets are ready to show at the door.</div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#f5f1fa"
    style="background-color:#f5f1fa;font-family:Arial,Helvetica,sans-serif;color:#201734">
    <tr><td align="center" style="padding:24px 12px">
      <!--[if mso]><table role="presentation" width="600" align="center" cellpadding="0" cellspacing="0"><tr><td><![endif]-->
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0"
        style="width:100%;max-width:600px;background-color:#ffffff;border:1px solid #ddd5ec;border-radius:16px;overflow:hidden">
        <tr><td bgcolor="#312051" style="padding:24px;background-color:#312051;color:#ffffff">
          <p style="margin:0 0 6px;font-size:14px;line-height:20px;font-weight:bold;color:#f1d9ff">BURTON PRIDE</p>
          <h1 style="margin:0;font-size:28px;line-height:34px;color:#ffffff">Your event tickets</h1>
        </td></tr>
        <tr><td>
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>
            <td width="17%" height="5" bgcolor="#db4c65" style="font-size:0">&nbsp;</td>
            <td width="17%" height="5" bgcolor="#f28b44" style="font-size:0">&nbsp;</td>
            <td width="16%" height="5" bgcolor="#edc552" style="font-size:0">&nbsp;</td>
            <td width="16%" height="5" bgcolor="#329a77" style="font-size:0">&nbsp;</td>
            <td width="17%" height="5" bgcolor="#567ddc" style="font-size:0">&nbsp;</td>
            <td width="17%" height="5" bgcolor="#965ac3" style="font-size:0">&nbsp;</td>
          </tr></table>
        </td></tr>
        <tr><td style="padding:24px;font-size:16px;line-height:24px">
          <p style="margin:0 0 18px">Hi ${escapeHtml(order.buyer_name)}, your booking is confirmed.</p>
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#f5f1fa"
            style="background-color:#f5f1fa;border-left:4px solid #7044a7;border-radius:8px">
            <tr><td style="padding:14px 16px">
              <h2 style="margin:0 0 6px;font-size:22px;line-height:28px;color:#312051">${escapeHtml(order.event_title)}</h2>
              <p style="margin:0">${escapeHtml(when)}</p>
              ${location}
            </td></tr>
          </table>
          <table role="presentation" cellspacing="0" cellpadding="0" style="margin:18px 0">
            <tr><td bgcolor="#593580" style="background-color:#593580;border-radius:8px;padding:12px 18px">
              <a href="${escapeHtml(link)}" style="display:inline-block;color:#ffffff;font-weight:bold;text-decoration:underline">Open or print your tickets</a>
            </td></tr>
          </table>
          <p style="margin:0 0 14px">Show one QR code per guest at the door, on your phone or on a printout. If the image is hidden, staff can use the manual code below it.</p>
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0">${ticketCards}</table>
          <p style="margin:6px 0 0;font-size:14px;line-height:22px;color:#514667">Please keep your ticket codes private until you arrive.</p>
        </td></tr>
        <tr><td bgcolor="#f5f1fa" style="padding:16px 24px;background-color:#f5f1fa;border-top:1px solid #ddd5ec;font-size:14px;line-height:22px;color:#514667">
          See you there,<br><strong>Burton Pride C.I.C.</strong>
        </td></tr>
      </table>
      <!--[if mso]></td></tr></table><![endif]-->
    </td></tr>
  </table>
</body>
</html>`;
    const current = await getOrder(order.id, order.event_id);
    if (current?.status !== "issued" || current.cancellation_requested_at || (current.contact_revision ?? null) !== revision) {
      return { sent: false, message: "The order changed before the email was sent. Refresh the order and try again." };
    }
    if (current.email_sent_at !== lastSent) return { sent: true };

    stage = "send";
    const { data, error } = await new Resend(config.apiKey).emails.send({
      from: config.from!,
      replyTo: process.env.EMAIL_REPLY_TO?.trim() || undefined,
      to: order.buyer_email,
      subject: "Your Burton Pride event tickets",
      html,
      attachments,
      text: [
        `Hello ${order.buyer_name},`, "", `Your tickets for ${order.event_title}`, when, order.event_location,
        "", ...codes.map(({ code, number }) => `Ticket ${number} — ${code}`),
        "", `Open or print your tickets: ${link}`, "", "Open the ticket link to view your QR codes, or show the manual codes at the door.",
      ].filter((line) => line !== null).join("\n"),
    }, { idempotencyKey });
    if (error) return ticketEmailFailure("provider_rejected", providerEmailMessage(error), error);
    if (!data?.id) return ticketEmailFailure("provider_missing_confirmation", "Resend did not confirm the send. Check the order in Resend before retrying.");
    stage = "record_send";
    const update = db.from("bp_event_ticket_orders").update({ email_sent_at: new Date().toISOString() })
      .eq("id", order.id).eq("status", "issued").is("cancellation_requested_at", null);
    const sameContact = revision ? update.eq("contact_revision", revision) : update.is("contact_revision", null);
    const sameSend = lastSent ? sameContact.eq("email_sent_at", lastSent) : sameContact.is("email_sent_at", null);
    const mark = await sameSend.select("id").maybeSingle();
    if (mark.error) return ticketEmailFailure(stage, "Resend accepted this email, but Ticket Hub could not update the order. Check Resend before retrying.");
    if (!mark.data) {
      const updated = await getOrder(order.id, order.event_id);
      if (!updated?.email_sent_at || updated.status !== "issued" || updated.cancellation_requested_at || (updated.contact_revision ?? null) !== revision) {
        return { sent: false, message: "The order changed during delivery. Check the guest’s details before sending again." };
      }
    }
    return { sent: true };
  } catch {
    return ticketEmailFailure(stage, stage === "prepare_tickets"
      ? "Ticket Hub could not prepare the email. Use Open tickets to view the issued tickets."
      : stage === "record_send"
        ? "Resend accepted this email, but Ticket Hub could not update the order. Check Resend before retrying."
        : "Ticket Hub could not reach Resend. Check the email provider before retrying.");
  }
}

export function matchesBuyer(order: TicketOrder, buyer: Buyer) {
  return order.issued_by === null && order.buyer_email === buyer.email
    && order.buyer_name === buyer.name && order.quantity === buyer.quantity;
}

export async function limitBooking(request: Request, email: string) {
  const address = process.env.VERCEL ? request.headers.get("x-vercel-forwarded-for")?.split(",")[0].trim() : null;
  const limits = [`email:${email}`, ...(address ? [`address:${address}`] : [])].sort();
  for (const limit of limits) {
    const bucket = createHash("sha256").update(limit).digest("hex");
    const { data, error } = await db.rpc("bp_ticket_attempt", { p_bucket: bucket });
    if (error) throw error;
    if (!data) throw new TicketError("Too many booking attempts. Please wait a few minutes.", 429);
  }
}

export async function readChargeRefunds(stripe: Stripe, charge: string, options?: Stripe.RequestOptions) {
  const refunds: Stripe.Refund[] = [];
  for await (const refund of stripe.refunds.list({ charge, limit: 100 }, options)) refunds.push(refund);
  return refunds;
}

export async function syncFullRefund(charge: Stripe.Charge, stripe: Stripe, refunds?: Stripe.Refund[]) {
  if (!charge.refunded || !charge.payment_intent) return null;
  const intent = typeof charge.payment_intent === "string"
    ? await stripe.paymentIntents.retrieve(charge.payment_intent)
    : charge.payment_intent;
  if (intent.metadata.purpose !== "bp_event_ticket") return null;
  const event = eventIdSchema.parse(intent.metadata.event_id);
  const order = orderIdSchema.parse(intent.metadata.order_id);
  const live = /^(sk|rk)_live_/.test(process.env.STRIPE_SECRET_KEY?.trim() ?? "");
  if (charge.livemode !== live || !charge.paid || charge.amount_refunded !== intent.amount_received) {
    throw new TicketError("Unexpected Stripe refund.", 400);
  }
  const confirmed = (refunds ?? await readChargeRefunds(stripe, charge.id))
    .filter((refund) => refund.status === "succeeded").reduce((total, refund) => total + refund.amount, 0);
  if (confirmed !== charge.amount_refunded) return null;
  const { data, error } = await db.rpc("bp_ticket_refund", {
    p_id: order, p_event: event, p_currency: charge.currency, p_total: charge.amount_refunded,
  });
  if (error) throw error;
  if (data === "missing") throw new TicketError("A refund has no matching Ticket Hub order.", 503);
  return data as "refunded";
}

export async function refreshTicketSession(sessionId: string) {
  const stripe = stripeClient();
  const session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ["payment_intent.latest_charge"] });
  const intent = typeof session.payment_intent === "object" ? session.payment_intent : null;
  const charge = intent && typeof intent.latest_charge === "object" ? intent.latest_charge : null;
  if (charge?.refunded) await syncFullRefund(charge, stripe);
  return session;
}

export async function syncTicketSession(session: Stripe.Checkout.Session, resendEmail = false) {
  const eventId = eventIdSchema.safeParse(session.metadata?.event_id);
  const orderId = orderIdSchema.safeParse(session.metadata?.order_id);
  const live = /^(sk|rk)_live_/.test(process.env.STRIPE_SECRET_KEY?.trim() ?? "");
  if (session.metadata?.purpose !== "bp_event_ticket" || !eventId.success || !orderId.success
    || session.mode !== "payment" || session.livemode !== live || session.client_reference_id !== orderId.data) {
    throw new TicketError("Unexpected Stripe Checkout session.", 400);
  }

  const paid = session.payment_status === "paid";
  if (!paid && session.status !== "expired") return { status: "reserved", emailed: false, emailError: undefined };
  const { data: status, error } = await db.rpc("bp_ticket_stripe_result", {
    p_id: orderId.data, p_session: session.id, p_event: eventId.data,
    p_currency: session.currency, p_total: session.amount_total, p_paid: paid,
  });
  if (error) throw error;
  if (status === "missing" && paid) throw new TicketError("A paid Checkout session has no matching Ticket Hub order.", 503);
  const order = status === "issued" ? await getOrder(orderId.data, eventId.data) : null;
  const delivery = order ? await emailTickets(order, resendEmail) : null;
  return { status, cancellationPending: Boolean(order?.cancellation_requested_at), emailed: delivery?.sent ?? false, emailError: delivery?.sent === false ? delivery.message : undefined };
}
