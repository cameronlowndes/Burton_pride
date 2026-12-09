import { reconcileRefundUpdate } from "@/lib/event-hub-app/ticketing/cancellation";
import { refreshTicketSession, response, stripeClient, syncFullRefund, syncTicketSession, ticketFailure } from "@/lib/event-hub-app/ticketing/server";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const signature = request.headers.get("stripe-signature");
  if (!signature) return response({ error: "Missing Stripe signature." }, 400);

  try {
    const stripe = stripeClient();
    let event;
    try {
      event = stripe.webhooks.constructEvent(
        await request.text(), signature, process.env.EVENT_TICKET_STRIPE_WEBHOOK_SECRET!.trim(),
      );
    } catch {
      return response({ error: "Invalid Stripe signature." }, 400);
    }

    if (event.type === "charge.refunded") await syncFullRefund(event.data.object, stripe);
    if (event.type === "refund.created" || event.type === "refund.updated") {
      await reconcileRefundUpdate(event.data.object, stripe);
    }

    if (event.type === "checkout.session.completed" || event.type === "checkout.session.expired"
      || event.type === "checkout.session.async_payment_succeeded") {
      const session = event.data.object;
      if (session.metadata?.purpose === "bp_event_ticket") {
        const result = await syncTicketSession(await refreshTicketSession(session.id));
        if (result.status === "issued" && !result.cancellationPending && !result.emailed) {
          return response({ error: "Tickets issued. Email delivery needs a retry." }, 503);
        }
      }
    }
    return response({ received: true });
  } catch (error) {
    return ticketFailure(error);
  }
}
