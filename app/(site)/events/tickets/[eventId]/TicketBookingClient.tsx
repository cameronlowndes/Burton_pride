"use client";

import Link from "next/link";
import { Ticket } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { publicTicketsApi, publicTicketsPath } from "@/lib/event-hub-app/ticketing/paths";

type EventDetails = { title: string; startsAt: string; location: string | null };
type PublicEvent = EventDetails & {
  description: string | null;
  unitPence: number;
  available: number;
  salesStatus: "open" | "closed" | "sold_out";
};
type Booking = EventDetails & {
  status: "issued" | "reserved" | "expired" | "refunded";
  tickets: { code: string; number: number; qrImage: string }[];
  emailed: boolean;
};

const pounds = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
const dateTime = new Intl.DateTimeFormat("en-GB", { dateStyle: "full", timeStyle: "short", timeZone: "Europe/London" });
const labelStyle = "block text-sm font-semibold";
const inputStyle = "mt-1.5 w-full rounded-xl border border-white/20 bg-slate-950 px-3 py-2 text-white outline-violet-300";
const button = "inline-flex items-center justify-center rounded-xl bg-violet-300 px-4 py-2 font-bold text-slate-950 hover:bg-violet-200 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-300 disabled:opacity-50";

export default function TicketBookingClient({ eventId, orderId, event }: {
  eventId: string; orderId: string | null; event: PublicEvent | null;
}) {
  const [booking, setBooking] = useState<Booking | null>(null);
  const [quantity, setQuantity] = useState(1);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const attempt = useRef<{ form: string; requestId: string; startedAt: number } | null>(null);

  useEffect(() => {
    if (!orderId) return;
    const controller = new AbortController();
    let timeout: number;
    const refresh = async () => {
      try {
        const res = await fetch(`${publicTicketsApi(eventId)}?order=${encodeURIComponent(orderId)}`, {
          cache: "no-store", signal: controller.signal,
        });
        const data = await res.json();
        if (controller.signal.aborted) return;
        if (!res.ok) {
          setError(data.error || "We could not load this booking.");
          if (res.status >= 500) timeout = window.setTimeout(refresh, 8000);
          return;
        }
        setBooking(data);
        if (data.status === "reserved") timeout = window.setTimeout(refresh, 5000);
      } catch {
        if (!controller.signal.aborted) {
          setError("We could not load your booking. Retrying shortly.");
          timeout = window.setTimeout(refresh, 8000);
        }
      }
    };
    void refresh();
    return () => { controller.abort(); window.clearTimeout(timeout); };
  }, [eventId, orderId]);

  async function checkout(fields: object) {
    if (submitting) return;
    setSubmitting(true);
    setError("");
    try {
      const res = await fetch(publicTicketsApi(eventId), {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(fields),
      });
      const result = await res.json();
      if (!res.ok) throw new Error(result.error || "The booking could not be completed.");
      window.location.assign(result.url);
      return;
    } catch (err) {
      setError(err instanceof Error ? err.message : "The booking could not be completed.");
      setSubmitting(false);
    }
  }

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!event) return;
    const data = new FormData(e.currentTarget);
    const fields = { name: String(data.get("name")), email: String(data.get("email")), quantity, expectedPrice: event.unitPence };
    const value = JSON.stringify(fields);
    if (attempt.current?.form !== value || Date.now() - attempt.current.startedAt > 5 * 60_000) {
      attempt.current = { form: value, requestId: crypto.randomUUID(), startedAt: Date.now() };
    }
    void checkout({ ...fields, requestId: attempt.current.requestId, startedAt: attempt.current.startedAt });
  }

  const details = booking ?? event;
  return (
    <main className="mx-auto min-h-[65vh] w-full max-w-3xl px-4 pb-14 pt-32 sm:px-6 sm:pt-36">
      <section className="rounded-3xl border border-white/15 bg-slate-950 p-5 text-white shadow-xl sm:p-8 print:border-black print:bg-white print:p-0 print:text-black">
        <Link href="/events#events" className="text-sm text-violet-200 underline print:hidden">Back to events</Link>
        <h1 className="mt-4 flex items-center gap-3 text-2xl font-black sm:text-3xl"><Ticket aria-hidden="true" /> {details?.title ?? "Your event tickets"}</h1>
        {details && <p className="mt-2 text-slate-300 print:text-black">{dateTime.format(new Date(details.startsAt))}{details.location && ` · ${details.location}`}</p>}

        {event?.description && <p className="mt-4 whitespace-pre-line text-slate-200">{event.description}</p>}
        {error && <p role="alert" className="mt-4 rounded-xl border border-red-300/35 bg-red-950 p-3 text-red-100">{error}</p>}

        {event && (event.salesStatus === "open" ? (
          <form className="mt-6 space-y-4 border-t border-white/15 pt-5" aria-labelledby="book-tickets" onSubmit={submit}>
            <h2 id="book-tickets" className="text-xl font-bold">Book tickets</h2>
            <p className="text-sm text-slate-300">
              {event.unitPence ? `${pounds.format(event.unitPence / 100)} per ticket` : "Free entry with a ticket"}
            </p>
            <label className={labelStyle}>Name<input className={inputStyle} name="name" maxLength={100} autoComplete="name" required /></label>
            <label className={labelStyle}>Email address<input className={inputStyle} name="email" type="email" autoComplete="email" maxLength={254} required /></label>
            <p className="text-sm text-slate-300">We’ll send your tickets to this address.</p>
            <label className={`${labelStyle} max-w-36`}>Number of tickets
              <select className={inputStyle} value={quantity} onChange={(e) => setQuantity(Number(e.target.value))}>
                {Array.from({ length: Math.min(10, event.available) }, (_, index) => index + 1)
                  .map((number) => <option key={number}>{number}</option>)}
              </select>
            </label>
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/15 pt-4">
              <p className="font-bold">{event.unitPence ? `Total ${pounds.format(event.unitPence * quantity / 100)}` : "Free tickets"}</p>
              <button className={button} disabled={submitting} type="submit">
                {submitting ? "Please wait…" : event.unitPence ? "Continue to Stripe" : "Book free tickets"}
              </button>
            </div>
          </form>
        ) : <p className="mt-5 rounded-xl bg-slate-900 p-4 text-slate-200">
          {event.salesStatus === "sold_out" ? "Tickets are sold out." : "Bookings are closed for this event."}
        </p>)}

        {orderId && !booking && !error && <p className="mt-5 text-slate-300" role="status">Checking your booking…</p>}
        {booking?.status === "reserved" && <div className="mt-5 space-y-3 rounded-xl bg-slate-900 p-4">
          <p role="status">Awaiting payment confirmation. Your tickets will appear here after payment.</p>
          <button type="button" className={button} disabled={submitting} onClick={() => void checkout({ resumeOrder: orderId })}>Continue payment</button>
        </div>}
        {booking?.status === "refunded" && <p className="mt-5">This booking was refunded. The original tickets are no longer valid.</p>}
        {booking?.status === "expired" && <div className="mt-5 space-y-3">
          <p>This reservation expired.</p><Link className={button} href={publicTicketsPath(eventId)}>Start a new booking</Link>
        </div>}
        {booking?.status === "issued" && <div className="mt-5 space-y-4">
          <p className="font-semibold">Booking confirmed. Show one QR code per guest at the door.</p>
          {booking.emailed && <p className="text-sm text-slate-300 print:text-black">We’ve also emailed your tickets.</p>}
          <ul className="space-y-2">
            {booking.tickets.map(({ code, number, qrImage }) => <li className="rounded-xl border border-white/15 p-4 print:break-inside-avoid print:border-black" key={code}>
              <span className="block font-semibold">Ticket {number}</span>
              {/* Use the private inline PNG so the ticket code is never sent to an image service. */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={qrImage} width={224} height={224} alt={`Door check-in QR code for ticket ${number}`} className="mt-2 h-auto max-w-full rounded-md bg-white" />
              <span className="mt-2 block text-xs text-slate-300 print:text-black">Manual code</span>
              <code className="break-all text-sm">{code}</code>
            </li>)}
          </ul>
          <button type="button" className={`${button} print:hidden`} onClick={() => window.print()}>Print tickets</button>
        </div>}
      </section>
    </main>
  );
}
