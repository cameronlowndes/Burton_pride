import type Stripe from "stripe";
import { supabaseAdmin as db } from "@/lib/supabase/supabaseAdmin";
import { eventIdSchema, getOrder, orderIdSchema, readChargeRefunds, stripeClient, syncFullRefund, syncTicketSession, ticketStripeSetupError, TicketError, type TicketOrder } from "./server";

const requestOptions = { maxNetworkRetries: 0, timeout: 6000 };
const liveMode = () => /^(sk|rk)_live_/.test(process.env.STRIPE_SECRET_KEY?.trim() ?? "");
const ticketMetadata = (metadata: Stripe.Metadata | null, order: TicketOrder) =>
  metadata?.purpose === "bp_event_ticket" && metadata.event_id === order.event_id && metadata.order_id === order.id;

async function cancelStripeOrder(order: TicketOrder, stripe: Stripe) {
  const sessionId = order.checkout_session;
  if (!sessionId) throw new TicketError("The order has no Stripe Checkout session.");
  const retrieve = () => stripe.checkout.sessions.retrieve(
    sessionId, { expand: ["payment_intent.latest_charge"] }, requestOptions,
  );
  let session = await retrieve();
  const total = order.unit_pence * order.quantity;
  const live = liveMode();
  if (!ticketMetadata(session.metadata, order) || session.id !== order.checkout_session
    || session.mode !== "payment" || session.client_reference_id !== order.id
    || session.livemode !== live || session.currency !== "gbp" || session.amount_total !== total) {
    throw new TicketError("The Stripe Checkout session does not match this order.");
  }

  if (session.status === "open") {
    try {
      session = await stripe.checkout.sessions.expire(session.id, {}, requestOptions);
    } catch (error) {
      // Checkout may have completed in the time since we read it.
      session = await retrieve();
      if (session.status === "open") throw error;
    }
  }
  if (session.status === "expired" && session.payment_status === "unpaid") {
    await syncTicketSession(session);
    return;
  }
  if (session.payment_status !== "paid") return;

  const intent = typeof session.payment_intent === "object" ? session.payment_intent : null;
  const charge = intent && typeof intent.latest_charge === "object" ? intent.latest_charge : null;
  if (!intent || !charge || !ticketMetadata(intent.metadata, order) || intent.amount_received !== total
    || !charge.paid || !charge.captured || charge.currency !== "gbp" || charge.amount_captured !== total || charge.livemode !== live) {
    throw new TicketError("The Stripe payment does not match the original order total.");
  }

  const refunds = await readChargeRefunds(stripe, charge.id, requestOptions);
  if (charge.refunded && await syncFullRefund(charge, stripe, refunds)) return;

  const confirmed = refunds.filter(({ status }) => status === "succeeded");
  const outstanding = total - confirmed.reduce((sum, refund) => sum + refund.amount, 0);
  const wholeOrder = Boolean(order.cancellation_requested_at);
  let ticketNumber: number | null = null;
  if (!wholeOrder) {
    const { data, error } = await db.from("bp_event_tickets").select("number")
      .eq("order_id", order.id).not("cancellation_requested_at", "is", null).is("cancelled_at", null)
      .order("number").limit(1).maybeSingle();
    if (error) throw error;
    if (!data) return;
    ticketNumber = data.number;
  }

  const ticketReference = ticketNumber === null ? "order" : String(ticketNumber);
  const amount = wholeOrder ? outstanding : order.unit_pence;
  const matchesRequest = (refund: Stripe.Refund) =>
    refund.metadata?.bp_cancellation_order === order.id && refund.metadata?.bp_ticket_number === ticketReference;

  const originalPartialRefund = wholeOrder ? undefined : confirmed.find(matchesRequest);
  if (originalPartialRefund && ticketNumber !== null) {
    await confirmSingleTicket(order, ticketNumber, originalPartialRefund);
    return;
  }
  if (charge.refunded || refunds.some(({ status }) => status === "pending" || status === "requires_action")) return;
  if (outstanding <= 0) return;
  if (!wholeOrder && outstanding <= amount) {
    throw new TicketError("There is another refund on this payment. Review it in Stripe or cancel the whole order.");
  }

  const previousFailure = refunds.find((refund) =>
    matchesRequest(refund) && (refund.status === "failed" || refund.status === "canceled"));
  const refund = await stripe.refunds.create({
    charge: charge.id, amount, metadata: { bp_cancellation_order: order.id, bp_ticket_number: ticketReference },
  }, { ...requestOptions, idempotencyKey: `bp-ticket-cancel/${order.id}/${ticketReference}/${amount}/${previousFailure?.id ?? "first"}` });
  if (refund.status === "failed" || refund.status === "canceled") {
    throw new TicketError("Stripe did not complete the refund.");
  }
  if (refund.status === "succeeded") {
    if (ticketNumber !== null) {
      await confirmSingleTicket(order, ticketNumber, refund);
    } else {
      const refreshed = await stripe.charges.retrieve(charge.id, {}, requestOptions);
      // Idempotent retries can return a refund already present in the list.
      await syncFullRefund(refreshed, stripe, [...refunds.filter(({ id }) => id !== refund.id), refund]);
    }
  }
}

export async function reconcileRefundUpdate(refund: Stripe.Refund, stripe: Stripe) {
  if (refund.status !== "succeeded" || !refund.charge) return;
  const charge = typeof refund.charge === "string" ? await stripe.charges.retrieve(refund.charge) : refund.charge;
  if (await syncFullRefund(charge, stripe)) return;

  const orderId = orderIdSchema.safeParse(refund.metadata?.bp_cancellation_order);
  const number = Number(refund.metadata?.bp_ticket_number);
  if (!orderId.success || !Number.isInteger(number) || number < 1 || number > 10 || !charge.payment_intent) return;
  const intent = typeof charge.payment_intent === "string"
    ? await stripe.paymentIntents.retrieve(charge.payment_intent) : charge.payment_intent;
  const eventId = eventIdSchema.safeParse(intent.metadata.event_id);
  if (!eventId.success) return;
  const order = await getOrder(orderId.data, eventId.data);
  if (!order || order.status !== "issued" || order.cancellation_requested_at || !ticketMetadata(intent.metadata, order)) return;
  if (!charge.paid || !charge.captured || charge.currency !== "gbp" || charge.amount_captured !== order.quantity * order.unit_pence
    || (charge.livemode !== liveMode())) {
    throw new TicketError("The Stripe refund does not match the original ticket payment.");
  }
  await confirmSingleTicket(order, number, refund);
}

async function confirmSingleTicket(order: TicketOrder, number: number, refund: Stripe.Refund) {
  if (refund.amount !== order.unit_pence || refund.currency !== "gbp") {
    throw new TicketError("The Stripe refund does not match this ticket price.");
  }
  const { error } = await db.rpc("bp_ticket_finish_single_cancel", {
    p_event: order.event_id, p_order: order.id, p_number: number, p_amount: refund.amount,
  });
  if (error) throw error;
}

export async function pendingCancellations(eventId: string) {
  const { data, error } = await db.rpc("bp_ticket_pending_cancellations", { p_event: eventId });
  if (error) throw error;
  return Number(data ?? 0);
}

export async function processTicketCancellations(eventId: string, orderId: string | null = null) {
  if (await pendingCancellations(eventId) === 0) return { pending: 0, failed: 0 };
  const setupError = ticketStripeSetupError();
  if (setupError) return { pending: await pendingCancellations(eventId), failed: 1, warning: setupError };
  const stripe = stripeClient();

  const { data, error } = await db.rpc("bp_ticket_claim_cancellations", { p_event: eventId, p_order: orderId });
  if (error) throw error;
  const results = await Promise.allSettled(((data ?? []) as TicketOrder[]).map((order) => cancelStripeOrder(order, stripe)));
  const failed = results.filter((result) => result.status === "rejected").length;
  if (failed) console.error("Stripe cancellation needs a retry", { count: failed });
  return { pending: await pendingCancellations(eventId), failed };
}
