"use client";

import { EVENT_HUB_PATHS } from "@/lib/event-hub-app/paths";

import Link from "next/link";
import { CalendarDays, Camera, ScanLine, Ticket } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { publicTicketsPath, TICKET_ADMIN_API, TICKET_HUB } from "@/lib/event-hub-app/ticketing/paths";
import TicketQrScanner from "./TicketQrScanner";

type EventOption = { id: string; title: string; start_at: string };
type OrderTicket = {
  code: string; number: number; checked_in_at: string | null;
  cancellation_requested_at: string | null; cancelled_at: string | null;
};
type Order = {
  id: string; buyer_name: string; buyer_email: string; unit_pence: number; quantity: number;
  status: "reserved" | "issued" | "expired" | "refunded" | "cancelled";
  cancellation_requested_at: string | null; email_sent_at: string | null; issued_by: string | null;
  contact_revision: string | null;
  cancelled_quantity: number;
  tickets: OrderTicket[];
  replaces_order_id: string | null;
};
type HubData = {
  event: EventOption & { is_published: boolean; repeat_rule: string | null };
  settings: { capacity: number; unit_pence: number; sales_open: boolean; ticketing_disabled: boolean } | null;
  inventory: { issued: number; reserved: number; gross_pence: number; checked_in: number };
  orders: Order[];
  total: number;
  pendingCancellations: number;
};
const input = "mt-1 w-full min-w-0 rounded-xl border border-white/20 bg-slate-950 px-3 py-2 text-white focus-visible:outline-2 focus-visible:outline-violet-300";
const button = "inline-flex items-center justify-center gap-2 rounded-xl border border-white/15 bg-white/5 px-3 py-2 text-sm font-semibold hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-violet-300 disabled:opacity-50";
const danger = "rounded-xl border border-red-300/30 bg-red-950 px-4 py-2 text-sm font-semibold text-red-100 hover:bg-red-900 focus-visible:outline-2 focus-visible:outline-red-200 disabled:opacity-50";
const primary = "rounded-xl bg-violet-300 px-4 py-2 text-sm font-bold text-slate-950 hover:bg-violet-200 focus-visible:outline-2 focus-visible:outline-violet-100 disabled:opacity-50";
const panel = "min-w-0 rounded-2xl border border-white/10 bg-slate-900/80 p-4 sm:p-5";
const pounds = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
const date = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeZone: "Europe/London" });

function orderStatus(order: Order) {
  if (order.status === "cancelled") return "Cancelled";
  if (order.status === "refunded") return "Refunded";
  if (order.status === "expired") return "Expired";
  if (order.cancellation_requested_at) return "Cancellation pending";
  if (order.status === "reserved") return "Awaiting payment";
  return order.issued_by ? "Complimentary" : "Issued";
}

async function readResult(res: Response) {
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || data?.message || "The request could not be completed.");
  if (!data || typeof data !== "object") throw new Error("Ticket Hub returned an unexpected response. Try again.");
  return data;
}

export default function TicketHubClient({ events, initialEvent, canManage, canManageWebsiteEvents }: {
  events: EventOption[];
  initialEvent: string;
  canManage: boolean;
  canManageWebsiteEvents: boolean;
}) {
  const [selected, setSelected] = useState(initialEvent || events[0]?.id || "");
  const [data, setData] = useState<HubData | null>(null);
  const [capacity, setCapacity] = useState("");
  const [price, setPrice] = useState("0");
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState(0);
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [editingOrder, setEditingOrder] = useState<Order | null>(null);
  const [replacementLink, setReplacementLink] = useState("");
  const replacementAttempt = useRef<{ value: string; key: string; startedAt: number } | null>(null);
  const [cancellation, setCancellation] = useState<{ order: Order | null } | null>(null);
  const [confirmation, setConfirmation] = useState("");
  const [selectedTicket, setSelectedTicket] = useState("");
  const [stripeWarning, setStripeWarning] = useState("");
  const [processingQueue, setProcessingQueue] = useState(false);
  const cancellationDialog = useRef<HTMLDialogElement>(null);
  const actionInFlight = useRef(false);
  const editDialog = useRef<HTMLDialogElement>(null);
  const [camera, setCamera] = useState(false);
  const [doorBusy, setDoorBusy] = useState(false);
  const [doorResult, setDoorResult] = useState<{ ok: boolean; message: string } | null>(null);
  const doorInFlight = useRef(false);
  const settingsEvent = useRef("");
  const issueAttempt = useRef<{ value: string; key: string } | null>(null);

  const load = useCallback(async (signal?: AbortSignal, syncSettings: "initial" | "saved" | false = false, quiet = false) => {
    if (!selected) { setLoading(false); return false; }
    if (!quiet) setLoading(true);
    try {
      const params = new URLSearchParams({ event: selected, page: String(page), email });
      const result: HubData = await readResult(await fetch(`${TICKET_ADMIN_API}?${params}`, { signal, cache: "no-store" }));
      if (signal?.aborted) return false;
      if (!result.event || !result.inventory || !Array.isArray(result.orders)) {
        throw new Error("Ticket Hub could not load this event’s details.");
      }
      setData(result);
      if (syncSettings === "saved" || (syncSettings === "initial" && settingsEvent.current !== selected)) {
        settingsEvent.current = selected;
        setCapacity(result.settings ? String(result.settings.capacity) : "");
        setPrice(result.settings ? (result.settings.unit_pence / 100).toFixed(2) : "0");
        setOpen(Boolean(result.settings?.sales_open));
      }
      return true;
    } catch (err) {
      if (!signal?.aborted) setError(err instanceof Error ? err.message : "Ticket Hub could not be loaded.");
      return false;
    } finally {
      if (!quiet && !signal?.aborted) setLoading(false);
    }
  }, [selected, page, email]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal, "initial");
    return () => controller.abort();
  }, [load]);

  useEffect(() => {
    if (!editingOrder) return;
    const dialog = editDialog.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, [editingOrder]);

  useEffect(() => {
    if (!cancellation) return;
    const dialog = cancellationDialog.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, [cancellation]);

  function openCancellation(order: Order | null) {
    setConfirmation("");
    setSelectedTicket("");
    setError("");
    setMessage("");
    setCancellation({ order });
  }

  function closeCancellation() {
    if (busy) return;
    setCancellation(null);
    setError("");
  }

  function closeEditor() {
    if (busy) return;
    setEditingOrder(null);
    setError("");
  }

  async function saveTicketDetails(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editingOrder) return;
    const fields = new FormData(event.currentTarget);
    const newEmail = String(fields.get("email")).trim().toLowerCase();
    if (editingOrder.status === "refunded") {
      const name = String(fields.get("name"));
      const quantity = Number(fields.get("quantity"));
      const price = Math.round(Number(fields.get("unitPrice")) * 100);
      const value = JSON.stringify([editingOrder.id, name, newEmail, quantity, price]);
      if (replacementAttempt.current?.value !== value) {
        replacementAttempt.current = { value, key: crypto.randomUUID(), startedAt: Date.now() };
      }
      const { key, startedAt } = replacementAttempt.current;
      const saved = await run({ action: "replace_paid", order: editingOrder.id, requestId: key, startedAt, name, email: newEmail, quantity, price });
      if (saved) {
        setEditingOrder(null);
        if (email && newEmail !== editingOrder.buyer_email) { setEmail(newEmail); setPage(0); }
      }
      return;
    }
    const quantity = editingOrder.issued_by ? Number(fields.get("quantity")) : undefined;
    if (quantity !== undefined && quantity < editingOrder.quantity &&
      !window.confirm(`Remove ${editingOrder.quantity - quantity} unused ticket(s)? Their QR codes will stop working.`)) return;
    const saved = await run({
      action: "edit_contact",
      order: editingOrder.id,
      revision: editingOrder.contact_revision ?? null,
      name: String(fields.get("name")),
      email: newEmail,
      quantity,
    });
    if (saved) {
      setEditingOrder(null);
      if (email && newEmail !== editingOrder.buyer_email) {
        setEmail(newEmail);
        setPage(0);
      }
    }
  }

  const run = useCallback(async (fields: Record<string, unknown>) => {
    if (actionInFlight.current || loading) return false;
    actionInFlight.current = true;
    setBusy(true);
    setMessage("");
    setError("");
    setReplacementLink("");
    try {
      const result = await readResult(await fetch(TICKET_ADMIN_API, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ event: selected, ...fields }),
      }));
      setMessage(result.message);
      const isQueueBatch = fields.action === "process_cancellations";
      if (typeof result.pending === "number") {
        setStripeWarning(result.warning || (result.failed ? "Stripe could not complete a cancellation yet. Use Check Stripe now to retry." : ""));
        const madeProgress = !isQueueBatch || result.pending < (data?.pendingCancellations ?? 0);
        setProcessingQueue(result.pending > 0 && !result.failed && madeProgress);
      } else if (isQueueBatch) {
        setProcessingQueue(false);
      }
      if (typeof result.bookingPath === "string") setReplacementLink(result.bookingPath);
      if (result.emailWarning) setError(result.emailWarning);
      const changesSettings = fields.action === "settings" || fields.action === "cancel_all" || fields.action === "restore_requirement";
      const refreshed = await load(undefined, changesSettings ? "saved" : false, isQueueBatch);
      if (!refreshed) setProcessingQueue(false);
      return true;
    } catch (err) {
      setProcessingQueue(false);
      setError(err instanceof Error ? err.message : "This action could not be completed.");
      return false;
    } finally {
      actionInFlight.current = false;
      setBusy(false);
    }
  }, [data?.pendingCancellations, load, loading, selected]);

  const pending = data?.event.id === selected ? data.pendingCancellations : 0;
  useEffect(() => {
    if (!processingQueue || !canManage || !pending || busy || loading || cancellation || editingOrder || camera || doorBusy) return;
    const timeout = window.setTimeout(() => void run({ action: "process_cancellations" }), 2500);
    return () => window.clearTimeout(timeout);
  }, [busy, camera, canManage, cancellation, doorBusy, editingOrder, loading, pending, processingQueue, run]);

  async function submitCancellation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!cancellation || confirmation !== "DELETE") return;
    const fields = cancellation.order
      ? selectedTicket
        ? { action: "cancel_ticket", order: cancellation.order.id, ticket: selectedTicket, confirmation }
        : { action: "cancel_order", order: cancellation.order.id, confirmation }
      : { action: "cancel_all", confirmation };
    if (await run(fields)) setCancellation(null);
  }

  async function issue(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const formData = new FormData(form);
    const fields = { name: String(formData.get("name")), email: String(formData.get("email")), quantity: Number(formData.get("quantity")) };
    const value = JSON.stringify([selected, fields]);
    if (issueAttempt.current?.value !== value) issueAttempt.current = { value, key: crypto.randomUUID() };
    if (await run({ action: "issue", requestId: issueAttempt.current.key, ...fields })) {
      issueAttempt.current = null;
      form.reset();
    }
  }

  const active = data?.event.id === selected ? data : null;
  const cancellableTickets = cancellation?.order?.tickets.filter((ticket) =>
    !ticket.checked_in_at && !ticket.cancellation_requested_at).sort((a, b) => a.number - b.number) ?? [];
  const configured = Boolean(active?.settings);
  const repeating = Boolean(active?.event.repeat_rule && active.event.repeat_rule !== "none");
  const ticketingDisabled = active?.settings?.ticketing_disabled === true;
  const savedOpen = active?.settings?.sales_open === true;
  const eventStarted = active ? Date.parse(active.event.start_at) <= Date.now() : false;
  const canOpen = !ticketingDisabled && Boolean(active?.event.is_published) && !repeating && !eventStarted;
  const remaining = active?.settings
    ? Math.max(0, active.settings.capacity - active.inventory.issued - active.inventory.reserved)
    : 0;
  const publicOpen = savedOpen && canOpen;
  const bookingStatus = ticketingDisabled ? "Tickets no longer required" : !configured ? "Public bookings are not set up"
    : !publicOpen ? "Public bookings closed"
      : remaining === 0 ? "No tickets currently available" : "Public bookings open";
  const bookingStatusDetail = ticketingDisabled ? "The website has removed the booking link for this event."
    : !active?.event.is_published ? "Publish this event in Website Events before opening bookings."
    : repeating ? "Create a separate website event for each ticketed date."
      : eventStarted ? "Online bookings close when the event starts."
        : publicOpen ? (remaining === 0 ? "All places are issued or reserved." : `${remaining} ${remaining === 1 ? "place" : "places"} available on the website.`)
          : "Tick Open public bookings and save to let guests book.";
  const saveSettingsLabel = open && !savedOpen ? "Save and open bookings"
    : !open && savedOpen ? "Save and close bookings" : "Save settings";
  const doorDisabled = (canManage && !configured) || busy || loading || doorBusy;

  async function checkTicket(code: string) {
    if (doorInFlight.current) return false;
    if (doorDisabled) {
      setDoorResult({ ok: false, message: "Wait for Ticket Hub to finish loading and scan again." });
      return false;
    }
    doorInFlight.current = true;
    setCamera(false);
    setDoorBusy(true);
    setDoorResult(null);
    try {
      const result = await readResult(await fetch(TICKET_ADMIN_API, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ event: selected, action: "check_in", code }),
      }));
      setDoorResult({ ok: true, message: result.message });
      if (canManage) setData((current) => current ? {
        ...current,
        inventory: { ...current.inventory, checked_in: current.inventory.checked_in + 1 },
      } : current);
      return true;
    } catch (error) {
      setDoorResult({ ok: false, message: error instanceof Error ? error.message : "The ticket could not be checked in." });
      return false;
    } finally {
      doorInFlight.current = false;
      setDoorBusy(false);
    }
  }

  return (
    <main className="w-full min-w-0 space-y-5 p-4 text-white sm:p-6">
      <header className="flex flex-wrap items-start justify-between gap-4 rounded-3xl border border-white/10 bg-gradient-to-br from-violet-950 via-slate-900 to-slate-950 p-6">
        <div>
          <h1 className="flex items-center gap-3 text-3xl font-black"><Ticket aria-hidden="true" /> Ticket Hub</h1>
          <p className="mt-2 text-slate-300">{canManage ? "Manage bookings, issue complimentary tickets and check in guests." : "Verify ticket codes and check in guests."}</p>
        </div>
        {canManage && canManageWebsiteEvents && <Link href={EVENT_HUB_PATHS.websiteEvents} className={button}><CalendarDays size={17} aria-hidden="true" /> Website Events</Link>}
      </header>

      <div className={panel}>
        <label className="block max-w-xl font-semibold">Website event
          <select className={input} disabled={busy || doorBusy} value={selected} onChange={(e) => {
            setSelected(e.target.value); setPage(0); setEmail(""); setError(""); setMessage(""); setReplacementLink(""); setStripeWarning(""); setProcessingQueue(false);
            setData(null); setCamera(false); setDoorResult(null); settingsEvent.current = ""; issueAttempt.current = null;
            window.history.replaceState(null, "", `${TICKET_HUB}?event=${encodeURIComponent(e.target.value)}`);
          }}>
            <option value="">Choose an event</option>
            {selected && !events.some(({ id }) => id === selected) && <option value={selected}>{active?.event.title ?? "Selected event"}</option>}
            {events.map((event) => <option key={event.id} value={event.id}>{event.title} · {date.format(new Date(event.start_at))}</option>)}
          </select>
        </label>
      </div>

      {loading && <p role="status" className="text-slate-300">Loading ticket details…</p>}
      {error && !editingOrder && !cancellation && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-red-300/30 bg-red-950 p-3 text-red-100">
          <p role="alert">{error}</p>
          {!active && selected && !loading && (
            <button type="button" className={button} onClick={() => {
              setError("");
              void load(undefined, "initial");
            }}>Retry loading Ticket Hub</button>
          )}
        </div>
      )}
      {message && <div role="status" className="rounded-xl border border-emerald-300/30 bg-emerald-950 p-3 text-emerald-100">
        <p>{message}</p>
        {replacementLink && <Link href={replacementLink} target="_blank" rel="noreferrer" className="mt-2 inline-block underline">Open replacement booking</Link>}
      </div>}

      {active && (
        <>
          {canManage && <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
            {[
              ["Issued", active.inventory.issued],
              ["Reserved", active.inventory.reserved],
              ["Checked in", active.inventory.checked_in],
              ["Ticket payments before fees", pounds.format(active.inventory.gross_pence / 100)],
            ].map(([label, value]) => <div key={label} className={panel}><p className="text-sm text-slate-300">{label}</p><p className="mt-1 text-2xl font-bold tabular-nums">{value}</p></div>)}
          </div>}

          <div className={canManage ? "grid gap-4 xl:grid-cols-3" : "max-w-xl"}>
            {canManage && <form className={panel} onSubmit={(e) => {
              e.preventDefault();
              void run({ action: "settings", capacity: Number(capacity), price: Math.round(Number(price) * 100), open });
            }}>
              <h2 className="text-lg font-bold">Ticket settings</h2>
              <div aria-live="polite" className={`mt-3 rounded-xl border p-3 text-sm ${publicOpen && remaining > 0
                ? "border-emerald-300/30 bg-emerald-950 text-emerald-100"
                : "border-amber-300/25 bg-amber-950/50 text-amber-100"}`}>
                <p className="font-semibold">{bookingStatus}</p>
                <p className="mt-1 text-xs">{bookingStatusDetail}</p>
              </div>
              <label className="mt-3 block text-sm">Total event tickets (capacity)<input className={input} type="number" min="1" max="100000" required value={capacity} onChange={(e) => setCapacity(e.target.value)} /></label>
              <label className="mt-3 block text-sm">Price per ticket in GBP<input className={input} type="number" min="0" max="10000" step="0.01" required value={price} onChange={(e) => setPrice(e.target.value)} /></label>
              <p className="mt-2 text-xs text-slate-300">Enter £0 for free tickets. A price change applies to new bookings. Capacity includes issued and reserved tickets.</p>
              <label className="mt-3 flex items-center gap-2 text-sm">
                <input type="checkbox" checked={open} onChange={(e) => setOpen(e.target.checked)}
                  disabled={busy || loading || (!canOpen && !open)} />
                Open public bookings
              </label>
              {open !== savedOpen && <p className="mt-2 text-xs text-slate-300">This change will take effect when you save.</p>}
              <div className="mt-4 flex flex-wrap gap-2">
                <button className={primary} type="submit" disabled={busy || loading || repeating || (open && !canOpen)}>{saveSettingsLabel}</button>
                {configured && active.event.is_published && <Link href={publicTicketsPath(selected)} target="_blank" rel="noreferrer" className={button}>
                  {publicOpen && remaining > 0 ? "Public booking page" : "Preview booking page"}
                </Link>}
              </div>
            </form>}

            {canManage && <form className={panel} onSubmit={issue}>
              <h2 className="text-lg font-bold">Issue complimentary tickets</h2>
              <p className="mt-2 text-sm text-slate-300">Reserve places for a guest without taking a payment. To edit an existing order, select Edit ticket details under Orders.</p>
              <label className="mt-3 block text-sm">Guest name<input className={input} name="name" maxLength={100} required /></label>
              <label className="mt-3 block text-sm">Guest email<input className={input} name="email" type="email" required /></label>
              <label className="mt-3 block text-sm">Quantity<input className={input} name="quantity" type="number" min="1" max="10" defaultValue="1" required /></label>
              <button className={`mt-4 ${primary}`} type="submit" disabled={!configured || ticketingDisabled || busy || loading || repeating}>Issue tickets</button>
            </form>}

            <section className={panel} aria-labelledby="door-check-in">
              <h2 id="door-check-in" className="flex items-center gap-2 text-lg font-bold"><ScanLine size={19} aria-hidden="true" /> Door check-in</h2>
              <p className="mt-2 text-sm text-slate-300">Scan one QR code per guest from their email, ticket page or printout.</p>
              <button
                type="button"
                className={`mt-4 inline-flex items-center gap-2 ${camera ? button : primary}`}
                disabled={!camera && doorDisabled}
                onClick={() => {
                  if (!camera) setDoorResult(null);
                  setCamera(!camera);
                }}
              >
                <Camera size={18} aria-hidden="true" />
                {camera ? "Stop camera" : doorResult ? "Scan next ticket" : "Scan ticket QR"}
              </button>
              {camera && <TicketQrScanner
                reloadHref={`${TICKET_HUB}?event=${encodeURIComponent(selected)}`}
                onTicket={(code) => {
                  setCamera(false);
                  void checkTicket(code);
                }}
              />}
              {doorBusy && <p role="status" className="mt-3 text-sm text-slate-300">Checking ticket…</p>}
              {doorResult && <p role={doorResult.ok ? "status" : "alert"} className={`mt-3 rounded-xl border p-3 text-sm font-semibold ${doorResult.ok
                ? "border-emerald-300/30 bg-emerald-950 text-emerald-100"
                : "border-red-300/30 bg-red-950 text-red-100"}`}>{doorResult.message}</p>}
              <form className="mt-4 border-t border-white/10 pt-4" onSubmit={async (e) => {
                e.preventDefault();
                const form = e.currentTarget;
                const code = String(new FormData(form).get("code")).trim();
                if (await checkTicket(code)) {
                  form.reset();
                  form.querySelector("input")?.focus();
                }
              }}>
                <label className="block text-sm">Enter ticket code manually<input className={input} name="code" autoComplete="off" spellCheck={false} maxLength={36} required /></label>
                <button className={`mt-3 ${button}`} type="submit" disabled={doorDisabled}>Check in guest</button>
              </form>
            </section>
          </div>

          {canManage && configured && <section className={panel} aria-labelledby="ticket-cancellations">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <h2 id="ticket-cancellations" className="text-lg font-bold">Ticket cancellations</h2>
                <p className="mt-1 text-sm text-slate-300">{ticketingDisabled
                  ? "Guests can attend without a ticket. You can restore the ticket requirement here."
                  : "Cancel all current orders for this event, refund payments and remove the need for tickets."}</p>
              </div>
              {ticketingDisabled
                ? <button type="button" className={button} disabled={busy || loading || pending > 0}
                    onClick={() => void run({ action: "restore_requirement" })}>Restore ticket requirement</button>
                : <button type="button" className={danger} disabled={busy || loading}
                    onClick={() => openCancellation(null)}>Cancel all tickets</button>}
            </div>
            {pending > 0 && <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-300/25 bg-amber-950/40 p-3 text-sm text-amber-100">
              <div>
                <p role="status">{pending} {pending === 1 ? "order is" : "orders are"} awaiting Stripe confirmation.</p>
                <p className="mt-1">{stripeWarning || (processingQueue
                  ? "Processing cancellations while the queue is making progress."
                  : "Select Check Stripe now to continue processing cancellations or check for a refund.")}</p>
              </div>
              <button type="button" className={button} disabled={busy || loading}
                onClick={() => void run({ action: "process_cancellations" })}>Check Stripe now</button>
            </div>}
          </section>}

          {canManage && <section className={panel}>
            <div className="flex flex-wrap items-end justify-between gap-3">
              <h2 className="text-lg font-bold">Orders</h2>
              <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => {
                e.preventDefault();
                setError(""); setPage(0); setEmail(String(new FormData(e.currentTarget).get("email")).trim());
              }}>
                <label className="text-sm">Find by buyer email<input type="email" name="email" className={input} defaultValue={email} key={`${selected}:${email}`} /></label>
                <button className={button} type="submit" disabled={busy}>Find orders</button>
              </form>
            </div>
            <div className="mt-4 overflow-x-auto">
              <table className="w-full min-w-[640px] text-left text-sm">
                <thead className="border-b border-white/15 text-slate-300"><tr>{["Buyer", "Tickets", "Per ticket", "Original total", "Status", "Email", "Actions"].map((label) => <th scope="col" className="p-2" key={label}>{label}</th>)}</tr></thead>
                <tbody>
                  {active.orders.map((order) => (
                    <tr key={order.id} className="border-b border-white/10">
                      <td className="p-2"><strong>{order.buyer_name}</strong><br /><span className="text-slate-300">{order.buyer_email}</span></td>
                      <td className="p-2">
                        {order.quantity}
                        {order.status === "issued" && !order.cancellation_requested_at && order.cancelled_quantity > 0 &&
                          <span className="block text-xs text-slate-300">{order.cancelled_quantity} refunded</span>}
                        {order.status === "issued" && !order.cancellation_requested_at &&
                          order.tickets.some((ticket) => ticket.cancellation_requested_at && !ticket.cancelled_at) &&
                          <span className="block text-xs text-amber-200">Ticket refund pending</span>}
                      </td>
                      <td className="p-2">{pounds.format(order.unit_pence / 100)}</td>
                      <td className="p-2">{pounds.format(order.quantity * order.unit_pence / 100)}</td>
                      <td className="p-2">{orderStatus(order)}</td>
                      <td className="p-2">{order.email_sent_at ? "Sent" : order.status === "issued" ? "Needs sending" : "—"}</td>
                      <td className="p-2"><div className="flex flex-wrap gap-2">
                        {!order.cancellation_requested_at && order.replaces_order_id && order.status === "reserved" && (
                          <Link className={button} href={`${publicTicketsPath(selected)}?order=${order.id}`} target="_blank" rel="noreferrer">Replacement payment page</Link>
                        )}
                        {!ticketingDisabled && order.status === "refunded" && order.unit_pence > 0 && (
                          <button className={button} type="button" disabled={busy || loading} onClick={() => {
                            setError("");
                            setMessage("");
                            setReplacementLink("");
                            replacementAttempt.current = null;
                            setEditingOrder(order);
                          }}>Create replacement</button>
                        )}
                        {!order.cancellation_requested_at && order.status === "issued" && <Link className={button} href={`${publicTicketsPath(selected)}?order=${order.id}`} target="_blank" rel="noreferrer">Open tickets</Link>}
                        {!order.cancellation_requested_at && order.status === "issued" && (
                          <>
                            <button className={button} type="button" disabled={busy || loading} onClick={() => {
                              setError("");
                              setMessage("");
                              setEditingOrder(order);
                            }}>Edit ticket details</button>
                            <button className={button} type="button" disabled={busy || loading} onClick={() => {
                              if (window.confirm(`Send the original tickets to ${order.buyer_email}?`)) {
                                void run({ action: "resend", order: order.id });
                              }
                            }}>{order.email_sent_at ? "Resend email" : "Send tickets"}</button>
                          </>
                        )}
                        {!order.cancellation_requested_at && (order.status === "issued" || order.status === "reserved") &&
                          <button className={danger} type="button" disabled={busy || loading} onClick={() => openCancellation(order)}>Cancel tickets</button>}
                        {!order.cancellation_requested_at && (order.status === "reserved" || (order.status === "issued" && order.unit_pence > 0)) &&
                          <button className={button} type="button" disabled={busy || loading} onClick={() => void run({ action: "retry", order: order.id })}>Check Stripe</button>}
                      </div></td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {!active.orders.length && <p className="mt-4 text-slate-300">No orders found.</p>}
            </div>
            {active.total > 40 && <div className="mt-4 flex items-center gap-2">
              <button className={button} type="button" disabled={busy || loading || page === 0} onClick={() => setPage(page - 1)}>Previous</button>
              <span className="text-sm text-slate-300">Page {page + 1} of {Math.ceil(active.total / 40)}</span>
              <button className={button} type="button" disabled={busy || loading || (page + 1) * 40 >= active.total} onClick={() => setPage(page + 1)}>Next</button>
            </div>}
          </section>}
        </>
      )}
      {cancellation && (
        <dialog ref={cancellationDialog} aria-labelledby="ticket-cancellation-title"
          className="fixed inset-0 m-auto w-[calc(100%_-_2rem)] max-w-lg rounded-2xl border border-white/15 bg-slate-950 p-5 text-white shadow-2xl backdrop:bg-black/70 sm:p-6"
          onCancel={(event) => { event.preventDefault(); closeCancellation(); }}>
          <h2 id="ticket-cancellation-title" className="text-xl font-bold">{cancellation.order ? "Cancel tickets" : "Cancel all tickets"}</h2>
          <p className="mt-2 text-sm font-semibold text-slate-200">{active?.event.title}</p>
          {cancellation.order ? <p className="mt-2 text-sm text-slate-300">Booking for {cancellation.order.buyer_name}.
            {cancellation.order.unit_pence > 0
              ? " Stripe will refund any payment for the selected tickets or close an unpaid checkout."
              : " The selected QR codes will stop working."}
          </p> : <p className="mt-2 text-sm text-slate-300">
            This event will stay on the website without a booking link. All active QR codes will stop working, unpaid checkouts will close and paid orders will be refunded through Stripe.
          </p>}
          <p className="mt-2 text-sm text-slate-300">This action cannot be undone.</p>
          {error && <p role="alert" className="mt-3 rounded-xl bg-red-950 p-3 text-red-100">{error}</p>}
          <form className="mt-4 space-y-4" onSubmit={submitCancellation}>
            {cancellation.order?.status === "issued" && cancellation.order.quantity > 1 && cancellableTickets.length > 0 &&
              <label className="block text-sm font-semibold">Tickets to cancel
                <select className={input} value={selectedTicket} disabled={busy} onChange={(event) => {
                  setSelectedTicket(event.target.value);
                  setConfirmation("");
                }}>
                  <option value="">Whole order</option>
                  {cancellableTickets.map((ticket) => <option value={ticket.code} key={ticket.code}>Ticket {ticket.number}</option>)}
                </select>
              </label>}
            <label className="block text-sm font-semibold">Type DELETE to confirm
              <input className={input} value={confirmation} onChange={(event) => setConfirmation(event.target.value)}
                autoComplete="off" autoCapitalize="none" spellCheck={false} required disabled={busy} />
            </label>
            <div className="flex flex-wrap justify-end gap-2">
              <button className={button} type="button" disabled={busy} onClick={closeCancellation}>Go back</button>
              <button className={danger} type="submit" disabled={busy || loading || confirmation !== "DELETE"}>
                {busy ? "Submitting…" : cancellation.order
                  ? selectedTicket ? "Cancel selected ticket" : "Cancel whole order"
                  : "Cancel all orders and remove requirement"}
              </button>
            </div>
          </form>
        </dialog>
      )}
      {editingOrder && (
        <dialog
          ref={editDialog}
          aria-labelledby="ticket-contact-title"
          onCancel={(event) => { event.preventDefault(); closeEditor(); }}
          className="fixed inset-0 m-auto w-[calc(100%_-_2rem)] max-w-lg rounded-2xl border border-white/15 bg-slate-950 p-5 text-white shadow-2xl backdrop:bg-black/70 sm:p-6"
        >
          <h2 id="ticket-contact-title" className="text-xl font-bold">{editingOrder.status === "refunded" ? "Replace paid order" : "Edit ticket details"}</h2>
          <p className="mt-2 text-sm text-slate-300">{editingOrder.status === "refunded"
            ? "Set the quantity and price. For a paid replacement, share the payment page with the guest. Enter £0 to issue a free replacement."
            : "Update the guest’s details. After changing the email address or quantity, use Send tickets to share the current QR codes."}</p>
          {editingOrder.status === "issued" && editingOrder.unit_pence > 0 && (
            <p className="mt-2 text-sm text-slate-300">
              To change what a guest paid, cancel and refund the whole order, then create a replacement with the new price and quantity.
            </p>
          )}
          <form className="mt-4 space-y-4" onSubmit={saveTicketDetails}>
            <label className="block text-sm">Guest name
              <input className={input} name="name" defaultValue={editingOrder.buyer_name} maxLength={100} required />
            </label>
            <label className="block text-sm">Guest email
              <input className={input} name="email" type="email" defaultValue={editingOrder.buyer_email} maxLength={254} required />
            </label>
            {editingOrder.issued_by || editingOrder.status === "refunded" ? (
              <label className="block text-sm">Quantity
                <input className={input} name="quantity" type="number" min="1" max="10" step="1" defaultValue={editingOrder.quantity} required />
                {editingOrder.status !== "refunded" && <span className="mt-1 block text-xs text-slate-300">Only unused tickets can be removed.</span>}
              </label>
            ) : (
              <p className="text-sm text-slate-300">This order has {editingOrder.quantity} ticket(s) at {pounds.format(editingOrder.unit_pence / 100)} each. To change the amount or quantity, refund it in Stripe and use Check Stripe. Then choose Create replacement.</p>
            )}
            {editingOrder.status === "refunded" && (
              <label className="block text-sm">Price per replacement ticket in GBP
                <input className={input} name="unitPrice" type="number" min="0" max="10000" step="0.01" defaultValue={(editingOrder.unit_pence / 100).toFixed(2)} required />
              </label>
            )}
            {error && <p role="alert" className="rounded-xl border border-red-300/30 bg-red-950 p-3 text-sm text-red-100">{error}</p>}
            <div className="flex flex-wrap justify-end gap-2">
              <button type="button" className={button} onClick={closeEditor} disabled={busy}>Cancel</button>
              <button type="submit" className={primary} disabled={busy || loading}>{busy ? "Saving…" : editingOrder.status === "refunded" ? "Create replacement" : "Save ticket details"}</button>
            </div>
          </form>
        </dialog>
      )}
    </main>
  );
}
