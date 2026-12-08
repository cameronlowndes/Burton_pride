"use client";

import Link from "next/link";
import { CalendarDays, Camera, ScanLine, Ticket } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { publicTicketsPath, TICKET_ADMIN_API, TICKET_HUB } from "@/lib/event-hub-app/ticketing/paths";
import TicketQrScanner from "./TicketQrScanner";

type EventOption = { id: string; title: string; start_at: string };
type Order = {
  id: string; buyer_name: string; buyer_email: string; unit_pence: number; quantity: number;
  status: "reserved" | "issued" | "expired" | "refunded"; email_sent_at: string | null; issued_by: string | null;
  contact_revision: string | null;
};
type HubData = {
  event: EventOption & { is_published: boolean; repeat_rule: string | null };
  settings: { capacity: number; unit_pence: number; sales_open: boolean } | null;
  inventory: { issued: number; reserved: number; gross_pence: number; checked_in: number };
  orders: Order[];
  total: number;
};
const input = "mt-1 w-full min-w-0 rounded-xl border border-white/20 bg-slate-950 px-3 py-2 text-white focus-visible:outline-2 focus-visible:outline-violet-300";
const button = "inline-flex items-center justify-center gap-2 rounded-xl border border-white/15 bg-white/5 px-3 py-2 text-sm font-semibold hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-violet-300 disabled:opacity-50";
const primary = "rounded-xl bg-violet-300 px-4 py-2 text-sm font-bold text-slate-950 hover:bg-violet-200 focus-visible:outline-2 focus-visible:outline-violet-100 disabled:opacity-50";
const panel = "min-w-0 rounded-2xl border border-white/10 bg-slate-900/80 p-4 sm:p-5";
const pounds = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
const date = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeZone: "Europe/London" });

async function readResult(res: Response) {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "The request could not be completed.");
  return data;
}

export default function TicketHubClient({ events, initialEvent, canManage }: { events: EventOption[]; initialEvent: string; canManage: boolean }) {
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
  const editDialog = useRef<HTMLDialogElement>(null);
  const [camera, setCamera] = useState(false);
  const [doorBusy, setDoorBusy] = useState(false);
  const [doorResult, setDoorResult] = useState<{ ok: boolean; message: string } | null>(null);
  const doorInFlight = useRef(false);
  const settingsEvent = useRef("");
  const issueAttempt = useRef<{ value: string; key: string } | null>(null);

  const load = useCallback(async (signal?: AbortSignal, syncSettings: "initial" | "saved" | false = false) => {
    if (!selected) { setLoading(false); return; }
    setLoading(true);
    try {
      const params = new URLSearchParams({ event: selected, page: String(page), email });
      const result: HubData = await readResult(await fetch(`${TICKET_ADMIN_API}?${params}`, { signal, cache: "no-store" }));
      if (signal?.aborted) return;
      setData(result);
      if (syncSettings === "saved" || (syncSettings === "initial" && settingsEvent.current !== selected)) {
        settingsEvent.current = selected;
        setCapacity(result.settings ? String(result.settings.capacity) : "");
        setPrice(result.settings ? (result.settings.unit_pence / 100).toFixed(2) : "0");
        setOpen(Boolean(result.settings?.sales_open));
      }
    } catch (err) {
      if (!signal?.aborted) setError(err instanceof Error ? err.message : "Ticket Hub could not be loaded.");
    } finally {
      if (!signal?.aborted) setLoading(false);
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

  async function run(fields: Record<string, unknown>) {
    if (busy || loading) return false;
    setBusy(true);
    setMessage("");
    setError("");
    try {
      const result = await readResult(await fetch(TICKET_ADMIN_API, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ event: selected, ...fields }),
      }));
      setMessage(result.message);
      if (result.emailWarning) setError(result.emailWarning);
      await load(undefined, fields.action === "settings" ? "saved" : false);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : "This action could not be completed.");
      return false;
    } finally {
      setBusy(false);
    }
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
  const configured = Boolean(active?.settings);
  const repeating = Boolean(active?.event.repeat_rule && active.event.repeat_rule !== "none");
  const savedOpen = active?.settings?.sales_open === true;
  const eventStarted = active ? Date.parse(active.event.start_at) <= Date.now() : false;
  const canOpen = Boolean(active?.event.is_published) && !repeating && !eventStarted;
  const remaining = active?.settings
    ? Math.max(0, active.settings.capacity - active.inventory.issued - active.inventory.reserved)
    : 0;
  const publicOpen = savedOpen && canOpen;
  const bookingStatus = !configured ? "Public bookings are not set up"
    : !publicOpen ? "Public bookings closed"
      : remaining === 0 ? "No tickets currently available" : "Public bookings open";
  const bookingStatusDetail = !active?.event.is_published ? "Publish this event in Website Events before opening bookings."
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
        {canManage && <Link href="/Admin/EventHub/WebsiteEvents" className={button}><CalendarDays size={17} aria-hidden="true" /> Website Events</Link>}
      </header>

      <div className={panel}>
        <label className="block max-w-xl font-semibold">Website event
          <select className={input} disabled={busy || doorBusy} value={selected} onChange={(e) => {
            setSelected(e.target.value); setPage(0); setEmail(""); setError(""); setMessage("");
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
      {error && !editingOrder && <p role="alert" className="rounded-xl border border-red-300/30 bg-red-950 p-3 text-red-100">{error}</p>}
      {message && <p role="status" className="rounded-xl border border-emerald-300/30 bg-emerald-950 p-3 text-emerald-100">{message}</p>}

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
              <label className="mt-3 block text-sm">Total capacity<input className={input} type="number" min="1" max="100000" required value={capacity} onChange={(e) => setCapacity(e.target.value)} /></label>
              <label className="mt-3 block text-sm">Ticket price in GBP<input className={input} type="number" min="0" max="10000" step="0.01" required value={price} onChange={(e) => setPrice(e.target.value)} /></label>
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
              <button className={`mt-4 ${primary}`} type="submit" disabled={!configured || busy || loading || repeating}>Issue tickets</button>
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
                <thead className="border-b border-white/15 text-slate-300"><tr>{["Buyer", "Tickets", "Total", "Status", "Email", "Actions"].map((label) => <th scope="col" className="p-2" key={label}>{label}</th>)}</tr></thead>
                <tbody>
                  {active.orders.map((order) => (
                    <tr key={order.id} className="border-b border-white/10">
                      <td className="p-2"><strong>{order.buyer_name}</strong><br /><span className="text-slate-300">{order.buyer_email}</span></td>
                      <td className="p-2">{order.quantity}</td>
                      <td className="p-2">{pounds.format(order.quantity * order.unit_pence / 100)}</td>
                      <td className="p-2">{order.issued_by ? "Complimentary" : order.status === "reserved" ? "Awaiting payment" : order.status === "issued" ? "Issued" : order.status === "refunded" ? "Refunded" : "Expired"}</td>
                      <td className="p-2">{order.email_sent_at ? "Sent" : order.status === "issued" ? "Needs sending" : "—"}</td>
                      <td className="p-2"><div className="flex flex-wrap gap-2">
                        {order.status === "issued" && <Link className={button} href={`${publicTicketsPath(selected)}?order=${order.id}`} target="_blank" rel="noreferrer">Open tickets</Link>}
                        {order.status === "issued" && (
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
                        {(order.status === "reserved" || (order.status === "issued" && order.unit_pence > 0)) &&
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
      {editingOrder && (
        <dialog
          ref={editDialog}
          aria-labelledby="ticket-contact-title"
          onCancel={(event) => { event.preventDefault(); closeEditor(); }}
          className="fixed inset-0 m-auto w-[calc(100%_-_2rem)] max-w-lg rounded-2xl border border-white/15 bg-slate-950 p-5 text-white shadow-2xl backdrop:bg-black/70 sm:p-6"
        >
          <h2 id="ticket-contact-title" className="text-xl font-bold">Edit ticket details</h2>
          <p className="mt-2 text-sm text-slate-300">Update the guest’s details. After changing the email address or quantity, use Send tickets to share the current QR codes.</p>
          <form className="mt-4 space-y-4" onSubmit={saveTicketDetails}>
            <label className="block text-sm">Guest name
              <input className={input} name="name" defaultValue={editingOrder.buyer_name} maxLength={100} required />
            </label>
            <label className="block text-sm">Guest email
              <input className={input} name="email" type="email" defaultValue={editingOrder.buyer_email} maxLength={254} required />
            </label>
            {editingOrder.issued_by ? (
              <label className="block text-sm">Quantity
                <input className={input} name="quantity" type="number" min="1" max="10" step="1" defaultValue={editingOrder.quantity} required />
                <span className="mt-1 block text-xs text-slate-300">Only unused tickets can be removed.</span>
              </label>
            ) : (
              <p className="text-sm text-slate-300">Quantity on this order is fixed at {editingOrder.quantity}.</p>
            )}
            {error && <p role="alert" className="rounded-xl border border-red-300/30 bg-red-950 p-3 text-sm text-red-100">{error}</p>}
            <div className="flex flex-wrap justify-end gap-2">
              <button type="button" className={button} onClick={closeEditor} disabled={busy}>Cancel</button>
              <button type="submit" className={primary} disabled={busy || loading}>{busy ? "Saving…" : "Save ticket details"}</button>
            </div>
          </form>
        </dialog>
      )}
    </main>
  );
}
