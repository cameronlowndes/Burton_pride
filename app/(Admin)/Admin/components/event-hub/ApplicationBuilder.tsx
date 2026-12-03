"use client";

import { useEffect, useId, useRef, useState } from "react";
import {
  fieldKinds, formDefinitionSchema, formPath, maxFields, templateSchema,
  type ApplicationForm as StoredForm, type ApplicationResponse, type FormDefinition, type FormField,
} from "@/lib/event-hub-app/application-forms/schema";
import StallsVendorsClient from "@/app/(site)/components/Client/EventHub/StallsVendorsClient";
import { bookingAnswerLabels, bookingTemplate, isBookingDocument, type BookingResponse } from "@/lib/event-hub-app/application-forms/booking";
import { ApplicationForm } from "@/lib/event-hub-app/application-forms/ApplicationForm";

const endpoint = "/api/admin/burton-pride-event-hub/application-forms";
const button = "rounded-lg border border-slate-500 px-3 py-2 text-sm font-semibold hover:bg-slate-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-pink-300 disabled:opacity-50";
const primary = `${button} border-pink-400 bg-pink-700 hover:bg-pink-800`;
const input = "mt-1 block w-full rounded-lg border border-slate-500 bg-slate-950 px-3 py-2 text-white focus-visible:outline-2 focus-visible:outline-pink-300";
const panel = "min-w-0 rounded-2xl border border-slate-700 bg-slate-900 p-4 sm:p-5";
const initialDraft: FormDefinition = { title: "", description: "", fields: [] };
const statusLabels = { draft: "Draft", published: "Published", closed: "Closed" };

type Tab = "Edit" | "Preview" | "Submissions" | "Reuse";

async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: "no-store", ...options });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.error || data?.message || "The application forms request failed. Try again.");
  return data;
}

function readableError(error: unknown) {
  return error instanceof Error ? error.message : "Something went wrong. Try again.";
}

export default function ApplicationBuilder({ eventId, events, canManage, locked, active }: {
  eventId: string; events: { id: string; label: string }[]; canManage: boolean; locked: boolean; active: boolean;
}) {
  const [forms, setForms] = useState<StoredForm[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<FormDefinition>(initialDraft);
  const [tab, setTab] = useState<Tab>("Edit");
  const [template, setTemplate] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [previewVersion, setPreviewVersion] = useState(0);
  const createRequest = useRef<{ id: string; template: string } | null>(null);
  const pending = useRef(false);
  const selected = forms.find((form) => form.id === selectedId);
  const writable = canManage && active && !locked;
  const dirty = JSON.stringify(draft) !== JSON.stringify(selected?.draft ?? initialDraft);
  const listUrl = `${endpoint}?eventId=${eventId}`;

  useEffect(() => {
    const controller = new AbortController();
    request<{ forms: StoredForm[] }>(listUrl, { signal: controller.signal }).then(({ forms }) => {
      if (controller.signal.aborted) return;
      setForms(forms);
      setSelectedId(forms[0]?.id ?? null);
      setDraft(forms[0]?.draft ?? initialDraft);
      if (!writable && forms[0]) setTab("Submissions");
    }).catch((err) => {
      if (!controller.signal.aborted) setError(readableError(err));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [listUrl, writable]);

  function confirmDiscard() {
    return !dirty || window.confirm("Discard the unsaved changes to this form?");
  }

  function selectForm(form?: StoredForm) {
    setSelectedId(form?.id ?? null);
    setDraft(form?.draft ?? initialDraft);
    setError("");
    setNotice("");
    setTab(writable ? "Edit" : "Submissions");
    setPreviewVersion((current) => current + 1);
    createRequest.current = null;
  }

  async function reload() {
    if (pending.current || !confirmDiscard()) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const { forms: updated } = await request<{ forms: StoredForm[] }>(listUrl);
      setForms(updated);
      selectForm(updated.find(({ id }) => id === selectedId) ?? updated[0]);
    } catch (err) {
      setError(readableError(err));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  async function save(action: "create" | "save" | "publish" | "close", definition = draft) {
    if (pending.current || !writable) return;
    setError("");
    setNotice("");

    const checked = formDefinitionSchema.safeParse(definition);
    if (action !== "close" && !checked.success) {
      setError(checked.error.issues[0]?.message || "Check the form details.");
      return;
    }
    if (action === "publish" && !definition.kind && !definition.fields.length) {
      setError("Add at least one question before publishing.");
      return;
    }
    if (action !== "create" && !selected) return;
    if (action === "close" && !window.confirm("Close this form to new submissions?")) return;

    let id = selected?.id;
    if (action === "create") {
      const content = JSON.stringify(checked.data);
      if (createRequest.current?.template !== content) createRequest.current = { id: crypto.randomUUID(), template: content };
      id = createRequest.current.id;
    }

    pending.current = true;
    setBusy(true);
    try {
      const { form } = await request<{ form: StoredForm }>(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action, eventId, id,
          ...(action !== "create" && { revision: selected?.revision }),
          ...(action !== "close" && { draft: checked.data }),
        }),
      });
      setForms((current) => [form, ...current.filter(({ id }) => id !== form.id)]);
      setSelectedId(form.id);
      if (action !== "close") setDraft(form.draft);
      if (action === "create") {
        setTab("Edit");
        createRequest.current = null;
        setTemplate("");
      }
      setNotice(action === "publish" ? `Version ${form.published_version} is live.` :
        action === "close" ? "Form closed to new applications." : "Draft saved.");
    } catch (err) {
      setError(readableError(err));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  function importTemplate() {
    try {
      if (template.length > 400000) throw new Error("This template is too large.");
      const parsed = templateSchema.safeParse(JSON.parse(template));
      if (!parsed.success) throw new Error(parsed.error.issues[0]?.message || "Enter a valid application form template.");
      void save("create", parsed.data.form);
    } catch (err) {
      setError(err instanceof SyntaxError ? "Paste the complete template JSON." : readableError(err));
    }
  }

  function changeField(index: number, updates: Partial<FormField>) {
    setDraft((current) => ({ ...current, fields: current.fields.map((field, i) => i === index ? { ...field, ...updates } : field) }));
  }

  function moveField(index: number, direction: number) {
    setDraft((current) => {
      const fields = [...current.fields];
      [fields[index], fields[index + direction]] = [fields[index + direction], fields[index]];
      return { ...current, fields };
    });
  }

  async function copy(value: string, label: string) {
    try {
      await navigator.clipboard.writeText(value);
      setNotice(`${label} copied.`);
      setError("");
    } catch {
      setError("Select and copy the text from the box.");
    }
  }

  const activePath = selected ? formPath(selected.id) : "";
  const [siteOrigin, setSiteOrigin] = useState("");
  useEffect(() => setSiteOrigin(window.location.origin), []);

  const templateCode = selected ? JSON.stringify({ version: 1, form: selected.draft }, null, 2) : "";
  const embedCode = selected
    ? `import PublishedApplicationForm from "@/lib/event-hub-app/application-forms/PublishedApplicationForm";\n\n// Render inside a page or Server Component\n<PublishedApplicationForm formId="${selected.id}" />`
    : "";

  return (
    <div className="mx-auto w-full max-w-7xl space-y-5 px-4 py-6 sm:px-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <h1 className="text-3xl font-bold">Application Builder</h1>
        <form className="flex flex-wrap items-end gap-2" method="get" onSubmit={(event) => { if (!confirmDiscard()) event.preventDefault(); }}>
          <div>
            <label htmlFor="builder-event" className="block text-sm font-semibold">Event</label>
            <select id="builder-event" name="eventId" className={input} defaultValue={eventId}>
              {events.map((event) => <option key={event.id} value={event.id}>{event.label}</option>)}
            </select>
          </div>
          <button type="submit" className={button} disabled={busy}>View event</button>
        </form>
      </header>
      {!active && <p role="status" className="rounded-lg border border-slate-500 bg-slate-900 p-3">This event is inactive. You can read submissions and copy saved templates.</p>}
      {active && locked && <p role="status" className="rounded-lg border border-amber-500/60 bg-amber-950 p-3">This event is locked. Published forms do not accept new applications while the event is locked.</p>}
      {error && <p role="alert" className="rounded-lg border border-red-400 bg-red-950 p-3 text-red-100">{error}</p>}
      {notice && <p role="status" className="rounded-lg border border-emerald-400/60 bg-emerald-950 p-3 text-emerald-100">{notice}</p>}
      <div className="grid gap-5 lg:grid-cols-[17rem_minmax(0,1fr)]">
        <aside className={panel} aria-labelledby="event-forms-heading">
          <h2 id="event-forms-heading" className="text-lg font-bold">Event forms</h2>
          <div className="mt-3 flex flex-wrap gap-2">
            {writable && <button className={primary} type="button" disabled={loading || busy} onClick={() => { if (confirmDiscard()) selectForm(); }}>New form</button>}
            {writable && <button className={button} type="button" disabled={loading || busy} onClick={() => {
              if (!confirmDiscard()) return;
              selectForm();
              setDraft(bookingTemplate);
            }}>Use Stalls &amp; Vendors template</button>}
            <button className={button} type="button" disabled={loading || busy} onClick={reload}>Reload forms</button>
          </div>
          {loading ? <p role="status" className="mt-4 text-slate-300">Loading forms…</p> : (
            <ul className="mt-4 max-h-[32rem] space-y-2 overflow-auto p-1">
              {forms.map((form) => (
                <li key={form.id}>
                  <button type="button" aria-pressed={form.id === selectedId} disabled={busy} className={`${button} w-full break-words text-left aria-pressed:border-pink-400 aria-pressed:bg-slate-800`}
                    onClick={() => { if (form.id !== selectedId && confirmDiscard()) selectForm(form); }}>
                    <span className="block">{form.draft.title}</span>
                    <span className="block text-xs text-slate-300">{statusLabels[form.status]}{form.status === "published" && form.has_unpublished_changes ? " · draft changes" : ""}</span>
                  </button>
                </li>
              ))}
              {forms.length === 0 && <li className="text-sm text-slate-300">No forms yet.</li>}
            </ul>
          )}
        </aside>

        {!loading && (selected || writable) && (
          <div className="min-w-0 space-y-4">
            <div className={panel}>
              <h2 className="break-words text-xl font-bold">{selected?.draft.title || draft.title || "New form"}</h2>
              <p className="mt-1 text-sm text-slate-300">{selected ? statusLabels[selected.status] : "Unsaved draft"}{selected?.published_version ? ` · Published version ${selected.published_version}` : ""}{dirty && " · Unsaved edits"}</p>
              <nav aria-label="Application form sections" className="mt-4 flex flex-wrap gap-2">
                {(["Edit", "Preview", "Submissions", "Reuse"] as const).filter((item) => {
                  if (item === "Edit") return writable;
                  if (item === "Submissions") return Boolean(selected);
                  if (item === "Reuse") return Boolean(selected) || writable;
                  return true;
                }).map((item) => (
                  <button key={item} type="button" aria-pressed={tab === item} className={`${button} aria-pressed:border-pink-400 aria-pressed:bg-slate-700`} onClick={() => { setTab(item); setError(""); setNotice(""); }}>{item}</button>
                ))}
              </nav>
            </div>

            {tab === "Edit" && writable && (
              <form className={panel} onSubmit={(event) => { event.preventDefault(); void save(selected ? "save" : "create"); }}>
                <fieldset disabled={busy} className="min-w-0 space-y-4">
                  <label className="block font-semibold">Form title<input className={input} value={draft.title} maxLength={120} required onChange={(e) => setDraft({ ...draft, title: e.target.value })} /></label>
                  <label className="block font-semibold">Introduction or applicant instructions<textarea className={input} rows={3} maxLength={2000} value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} /></label>
                  {draft.kind === "stalls_vendors" && <p className="rounded-lg border border-slate-600 p-3 text-sm text-slate-200">
                    This template includes the five booking options, organisation and contact details, address, stall details, safety and document uploads, registration evidence, accessibility, and declarations. Open Preview to see how the questions change for each option.
                  </p>}
                  {draft.fields.map((field, index) => (
                    <fieldset key={field.id} className="min-w-0 space-y-3 rounded-xl border border-slate-600 p-3">
                      <legend className="px-2 text-sm font-semibold">Question {index + 1}</legend>
                      <div className="grid gap-3 sm:grid-cols-2">
                        <label>Question label<input className={input} value={field.label} maxLength={120} required onChange={(e) => changeField(index, { label: e.target.value })} /></label>
                        <label>Answer type<select className={input} value={field.type} onChange={(e) => changeField(index, { type: e.target.value as FormField["type"], options: [] })}>
                          {Object.entries(fieldKinds).map(([type, label]) => <option key={type} value={type}>{label}</option>)}
                        </select></label>
                      </div>
                      <label className="block">Help text (optional)<input className={input} value={field.help} maxLength={300} onChange={(e) => changeField(index, { help: e.target.value })} /></label>
                      {field.type === "select" && <label className="block">Options, one per line<textarea className={input} rows={4} maxLength={2019} value={field.options.join("\n")} onChange={(e) => changeField(index, { options: e.target.value.split("\n") })} /></label>}
                      <label className="flex items-center gap-2"><input type="checkbox" checked={field.required} onChange={(e) => changeField(index, { required: e.target.checked })} /> Required question</label>
                      <div className="flex flex-wrap gap-2">
                        <button type="button" className={button} disabled={index === 0} aria-label={`Move question ${index + 1} up`} onClick={() => moveField(index, -1)}>Move up</button>
                        <button type="button" className={button} disabled={index === draft.fields.length - 1} aria-label={`Move question ${index + 1} down`} onClick={() => moveField(index, 1)}>Move down</button>
                        <button type="button" className={button} aria-label={`Remove question ${index + 1}`} onClick={() => setDraft({ ...draft, fields: draft.fields.filter(({ id }) => id !== field.id) })}>Remove</button>
                      </div>
                    </fieldset>
                  ))}
                  {!draft.kind && <button type="button" className={button} disabled={draft.fields.length >= maxFields} onClick={() => setDraft({ ...draft, fields: [...draft.fields, { id: crypto.randomUUID(), type: "text", label: "", help: "", required: false, options: [] }] })}>Add question</button>}
                  <div className="flex flex-wrap gap-2 border-t border-slate-700 pt-4">
                    <button className={primary} type="submit">{busy ? "Working…" : "Save draft"}</button>
                    {selected && <button className={button} type="button" onClick={() => void save("publish")}>{selected.status === "closed" ? "Reopen with this draft" : selected.status === "published" ? "Publish changes" : "Publish form"}</button>}
                    {selected?.status === "published" && <button className={button} type="button" onClick={() => void save("close")}>Close form</button>}
                  </div>
                </fieldset>
              </form>
            )}

            {tab === "Preview" && (draft.kind === "stalls_vendors"
              ? <StallsVendorsClient key={previewVersion} booking={{ title: draft.title, description: draft.description, eventId }} />
              : <ApplicationForm key={previewVersion} definition={draft} />)}
            {tab === "Submissions" && selected && <ResponseList key={selected.id} url={`${listUrl}&formId=${selected.id}`} />}
            {tab === "Reuse" && (
              <div className={`${panel} space-y-5`}>
                {selected && <>
                  <div className="flex flex-wrap gap-2">
                    {selected.status === "published" && active && !locked && <a href={activePath} target="_blank" rel="noreferrer" className={button}>Open public form</a>}
                    {writable && <button className={button} type="button" disabled={busy} onClick={() => {
                      if (confirmDiscard()) void save("create", { ...selected.draft, title: `${selected.draft.title.slice(0, 113)} (copy)` });
                    }}>Duplicate as draft</button>}
                  </div>
                  <p className="text-sm text-slate-300">The link and embed use the published version while the event is active and unlocked. Template JSON copies the saved draft questions and settings.</p>
                  <CopyBox label="Public link" value={`${siteOrigin}${activePath}`} onCopy={copy} />
                  <CopyBox label="React embed code" value={embedCode} onCopy={copy} rows={4} />
                  <CopyBox label="Saved template JSON" value={templateCode} onCopy={copy} rows={5} />
                </>}
                {writable && <div className="border-t border-slate-700 pt-4">
                  <label className="block font-semibold">Import template JSON<textarea rows={5} className={input} value={template} onChange={(e) => setTemplate(e.target.value)} /></label>
                  <button className={primary + " mt-3"} type="button" disabled={busy || !template.trim()} onClick={() => { if (confirmDiscard()) importTemplate(); }}>Import as new draft</button>
                </div>}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function CopyBox({ label, value, onCopy, rows = 2 }: {
  label: string; value: string; rows?: number; onCopy: (value: string, label: string) => Promise<void>;
}) {
  const id = useId();
  return <div>
    <label htmlFor={id} className="block font-semibold">{label}</label>
    <textarea id={id} readOnly rows={rows} className={`${input} font-mono text-sm`} value={value} />
    <button className={button + " mt-2"} type="button" onClick={() => void onCopy(value, label)}>Copy {label.toLowerCase()}</button>
  </div>;
}

function ResponseList({ url }: { url: string }) {
  const [page, setPage] = useState<{
    offset: number; rows: ApplicationResponse[]; bookings: BookingResponse[]; next: number | null;
  } | null>(null);
  const [paging, setPaging] = useState({ offset: 0, revision: 0 });
  const [error, setError] = useState("");
  const { offset, revision } = paging;

  useEffect(() => {
    const controller = new AbortController();
    request<{ responses?: ApplicationResponse[]; bookings?: BookingResponse[]; nextOffset: number | null }>(`${url}&offset=${offset}`, { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) setPage({ offset, rows: result.responses ?? [], bookings: result.bookings ?? [], next: result.nextOffset });
      }).catch((err) => {
        if (!controller.signal.aborted) setError(readableError(err));
      });
    return () => controller.abort();
  }, [url, offset, revision]);

  function showPage(nextOffset: number) {
    setPage(null);
    setError("");
    setPaging({ offset: nextOffset, revision: revision + 1 });
  }

  return (
    <section className={panel} aria-labelledby="builder-submissions">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="builder-submissions" className="text-lg font-bold">Submissions</h3>
        <button type="button" className={button} onClick={() => showPage(0)}>Refresh submissions</button>
      </div>
      {error && <p role="alert" className="mt-3 text-red-200">{error}</p>}
      {!page && !error && <p role="status" className="mt-3">Loading submissions…</p>}
      {page && <>
        {!page.rows.length && !page.bookings.length && <p className="mt-3 text-slate-300">No submissions on this page.</p>}
        <div className="mt-4 space-y-3">
          {page.bookings.map((booking) => <BookingSubmission key={booking.id} booking={booking} />)}
          {page.rows.map((item) => (
            <details className="rounded-lg border border-slate-600 px-3 py-2" key={item.id}>
              <summary className="cursor-pointer break-all">
                {new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/London" }).format(new Date(item.submitted_at))} · {item.id}
              </summary>
              <p className="mt-3 break-words text-sm text-slate-300">{item.form_snapshot.title} · Version {item.form_version}</p>
              <dl className="mt-3 space-y-3">
                {item.form_snapshot.fields.map(({ id, label }) => (
                  <div key={id} className="border-t border-slate-700 pt-2">
                    <dt className="break-words font-semibold">{label}</dt>
                    <dd className="whitespace-pre-wrap break-words text-slate-200">{typeof item.answers[id] === "boolean" ? item.answers[id] ? "Yes" : "No" : item.answers[id] || "No answer"}</dd>
                  </div>
                ))}
              </dl>
            </details>
          ))}
        </div>
        <div className="mt-4 flex flex-wrap gap-2">
          {page.offset > 0 && <button className={button} type="button" onClick={() => showPage(Math.max(0, page.offset - 20))}>Previous page</button>}
          {page.next !== null && <button className={button} type="button" onClick={() => showPage(page.next!)}>Next page</button>}
        </div>
      </>}
    </section>
  );
}


function BookingSubmission({ booking }: { booking: BookingResponse }) {
  const category = {
    stallholder: booking.pitch_type === "double" ? "Double pitch" : "Standard stall",
    food_vendor: "Food vendor",
    charity: "Registered charity",
    cic: "Community Interest Company",
  }[booking.application_type];
  const date = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/London" })
    .format(new Date(booking.created_at));
  const fee = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" }).format(booking.fee_pence / 100);

  return (
    <details className="rounded-lg border border-slate-600 px-3 py-2">
      <summary className="cursor-pointer break-words font-semibold">
        {booking.organisation_name} · {booking.application_reference} · {date}
      </summary>
      <p className="mt-3 text-sm text-slate-300">
        {category} · {fee} · Form version {booking.builder_form_version} · {booking.application_status.replaceAll("_", " ")} · {booking.payment_status.replaceAll("_", " ")}
      </p>
      <dl className="mt-3 space-y-3">
        {(Object.keys(bookingAnswerLabels) as (keyof typeof bookingAnswerLabels)[]).map((key) => {
          const value = booking[key];
          if (value === null || value === "") return null;
          return (
            <div key={key} className="border-t border-slate-700 pt-2">
              <dt className="font-semibold">{bookingAnswerLabels[key]}</dt>
              <dd className="whitespace-pre-wrap break-words text-slate-200">
                {isBookingDocument(key) && typeof value === "string"
                  ? <a href={value} target="_blank" rel="noreferrer" className="underline">Open document</a>
                  : typeof value === "boolean" ? value ? "Yes" : "No" : value}
              </dd>
            </div>
          );
        })}
      </dl>
    </details>
  );
}
