"use client";

import Link from "next/link";
import { TICKET_HUB } from "@/lib/event-hub-app/ticketing/paths";
import { WEBSITE_EVENTS_API } from "@/lib/event-hub-app/website-events-paths";
import { CalendarDays, Copy, ExternalLink, History, Plus, Radio, RefreshCw, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

type RepeatRule =
  | "none"
  | "daily"
  | "weekly"
  | "biweekly"
  | "triweekly"
  | "monthly";
type PriceType = "free" | "paid";

type EventRow = {
  id: string;
  title: string;
  slug: string;
  description: string | null;
  location: string | null;
  start_at: string;
  end_at: string | null;

  image_url: string | null;
  ticket_url: string | null;
  website_url?: string | null;

  is_published: boolean;
  is_planning?: boolean | null;

  repeat_rule?: RepeatRule | null;
  price_type?: PriceType | null;
  price_gbp?: number | null;
  is_free?: boolean | null;
};

type DraftEvent = {
  title: string;
  description: string;
  location: string;

  // ✅ split date + time (fixes UI and saves correctly)
  start_date: string; // YYYY-MM-DD
  start_time: string; // HH:mm
  end_date: string; // YYYY-MM-DD
  end_time: string; // HH:mm

  image_url: string;
  ticket_url: string;
  website_url: string;

  is_published: boolean;
  is_planning: boolean;

  repeat_rule: RepeatRule;
  price_type: PriceType;
  price_gbp: string;
};

const emptyDraft = (): DraftEvent => ({
  title: "",
  description: "",
  location: "",
  start_date: "",
  start_time: "",
  end_date: "",
  end_time: "",
  image_url: "",
  ticket_url: "",
  website_url: "",
  is_published: false,
  is_planning: false,
  repeat_rule: "none",
  price_type: "free",
  price_gbp: "",
});

type EventStatus = "ongoing" | "upcoming" | "expired";
type Filter = EventStatus | "all" | "published" | "draft" | "planning";
type SortOrder = "next" | "latest" | "title";
type EventAction = "publish" | "unpublish" | "delete";

const FILTERS: { id: Filter; label: string }[] = [
  { id: "all", label: "All events" },
  { id: "ongoing", label: "Live now" },
  { id: "upcoming", label: "Upcoming" },
  { id: "expired", label: "Past" },
  { id: "published", label: "Published" },
  { id: "draft", label: "Drafts" },
  { id: "planning", label: "In planning" },
];

const SECTIONS = [
  {
    status: "ongoing",
    title: "Live Now",
    empty: "No events are running right now.",
    icon: Radio,
    accent: "border-emerald-300/25 bg-emerald-400/10 text-emerald-100",
  },
  {
    status: "upcoming",
    title: "Upcoming Events",
    empty: "No upcoming events scheduled.",
    icon: CalendarDays,
    accent: "border-violet-300/25 bg-violet-400/10 text-violet-100",
  },
  {
    status: "expired",
    title: "Past Events",
    empty: "No past events yet.",
    icon: History,
    accent: "border-slate-400/25 bg-slate-400/10 text-slate-200",
  },
] as const;

const secondaryButton =
  "inline-flex items-center justify-center gap-2 rounded-xl border border-white/15 bg-white/5 px-3 py-2 text-sm font-semibold text-white/90 transition hover:bg-white/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-300 disabled:opacity-50";
const primaryButton =
  "inline-flex items-center justify-center gap-2 rounded-xl bg-violet-300 px-4 py-2 text-sm font-bold text-slate-950 transition hover:bg-violet-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-300 disabled:opacity-50";

const eventDateTime = new Intl.DateTimeFormat("en-GB", {
  dateStyle: "medium",
  timeStyle: "short",
});

function httpUrl(value?: string | null) {
  try {
    const url = new URL(value ?? "");
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

function pad2(n: number) {
  return String(n).padStart(2, "0");
}

function isoToLocalParts(iso: string) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return { date: "", time: "" };
  const date = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return { date, time };
}

function localPartsToIso(date: string, time: string) {
  // Interprets as local time (good for admin UI)
  const dt = new Date(`${date}T${time}`);
  if (Number.isNaN(dt.getTime())) return null;
  return dt.toISOString();
}

function formatPrice(ev: EventRow) {
  const isFree =
    ev.is_free === true ||
    ev.price_type === "free" ||
    (typeof ev.price_gbp === "number" && ev.price_gbp <= 0);

  if (isFree) return "Free";
  const p = typeof ev.price_gbp === "number" ? ev.price_gbp : 0;
  return `£${p.toFixed(2)}`;
}

function repeatLabel(rr?: string | null) {
  if (!rr || rr === "none") return "No repeat";
  if (rr === "daily") return "Daily";
  if (rr === "weekly") return "Weekly";
  if (rr === "biweekly") return "Every 2 weeks";
  if (rr === "triweekly") return "Every 3 weeks";
  if (rr === "monthly") return "Monthly";
  return rr;
}

function addRepeatInterval(date: Date, repeatRule: RepeatRule): Date {
  const next = new Date(date);

  switch (repeatRule) {
    case "daily":
      next.setDate(next.getDate() + 1);
      break;
    case "weekly":
      next.setDate(next.getDate() + 7);
      break;
    case "biweekly":
      next.setDate(next.getDate() + 14);
      break;
    case "triweekly":
      next.setDate(next.getDate() + 21);
      break;
    case "monthly":
      next.setMonth(next.getMonth() + 1);
      break;
    default:
      break;
  }

  return next;
}

type OccurrenceInfo = {
  start: Date;
  end: Date | null;
  status: EventStatus;
  isNextOccurrence: boolean;
};

/**
 * Work out the occurrence that should be shown in the admin UI.
 *
 * One-off events can expire normally.
 * Repeating events never become expired just because the first occurrence
 * has passed: the UI moves forward to the current or next occurrence.
 */
function getOccurrenceInfo(ev: EventRow, now = new Date()): OccurrenceInfo {
  const originalStart = new Date(ev.start_at);
  const originalEnd = ev.end_at ? new Date(ev.end_at) : null;
  const repeatRule = ev.repeat_rule || "none";

  if (Number.isNaN(originalStart.getTime())) {
    return {
      start: originalStart,
      end: originalEnd,
      status: "expired",
      isNextOccurrence: false,
    };
  }

  const validOriginalEnd =
    originalEnd && !Number.isNaN(originalEnd.getTime()) ? originalEnd : null;

  // Normal one-off event.
  if (repeatRule === "none") {
    if (validOriginalEnd) {
      if (validOriginalEnd.getTime() < now.getTime()) {
        return {
          start: originalStart,
          end: validOriginalEnd,
          status: "expired",
          isNextOccurrence: false,
        };
      }

      if (
        originalStart.getTime() <= now.getTime() &&
        now.getTime() <= validOriginalEnd.getTime()
      ) {
        return {
          start: originalStart,
          end: validOriginalEnd,
          status: "ongoing",
          isNextOccurrence: false,
        };
      }

      return {
        start: originalStart,
        end: validOriginalEnd,
        status: "upcoming",
        isNextOccurrence: false,
      };
    }

    return {
      start: originalStart,
      end: null,
      status: originalStart.getTime() < now.getTime() ? "expired" : "upcoming",
      isNextOccurrence: false,
    };
  }

  const durationMs = validOriginalEnd
    ? Math.max(0, validOriginalEnd.getTime() - originalStart.getTime())
    : null;

  // The recurring series has not started yet.
  if (originalStart.getTime() > now.getTime()) {
    return {
      start: originalStart,
      end:
        durationMs !== null
          ? new Date(originalStart.getTime() + durationMs)
          : null,
      status: "upcoming",
      isNextOccurrence: true,
    };
  }

  // Find the latest occurrence whose start is <= now.
  let currentStart = new Date(originalStart);
  let nextStart = addRepeatInterval(currentStart, repeatRule);

  // Safety limit prevents a malformed repeat rule from creating an infinite loop.
  let guard = 0;
  while (nextStart.getTime() <= now.getTime() && guard < 10000) {
    currentStart = nextStart;
    nextStart = addRepeatInterval(currentStart, repeatRule);
    guard += 1;
  }

  const currentEnd =
    durationMs !== null ? new Date(currentStart.getTime() + durationMs) : null;

  // If the latest occurrence is currently running, show it as ongoing.
  if (
    currentEnd &&
    currentStart.getTime() <= now.getTime() &&
    now.getTime() <= currentEnd.getTime()
  ) {
    return {
      start: currentStart,
      end: currentEnd,
      status: "ongoing",
      isNextOccurrence: false,
    };
  }

  // The latest occurrence has finished (or has no end time), so show the next one.
  return {
    start: nextStart,
    end: durationMs !== null ? new Date(nextStart.getTime() + durationMs) : null,
    status: "upcoming",
    isNextOccurrence: true,
  };
}

function matchesFilter(ev: EventRow, occurrence: OccurrenceInfo, filter: Filter) {
  switch (filter) {
    case "ongoing":
    case "upcoming":
    case "expired":
      return occurrence.status === filter;
    case "published": return ev.is_published;
    case "draft": return !ev.is_published;
    case "planning": return Boolean(ev.is_planning);
    default: return true;
  }
}

function eventToDraft(ev: EventRow): DraftEvent {
  const isFree =
    ev.is_free === true ||
    ev.price_type === "free" ||
    (typeof ev.price_gbp === "number" && ev.price_gbp <= 0);

  const start = isoToLocalParts(ev.start_at);
  const end = isoToLocalParts(ev.end_at ?? "");

  return {
    title: ev.title,
    description: ev.description ?? "",
    location: ev.location ?? "",
    start_date: start.date,
    start_time: start.time,
    end_date: end.date,
    end_time: end.time,
    image_url: ev.image_url ?? "",
    ticket_url: ev.ticket_url ?? "",
    website_url: ev.website_url ?? "",
    is_published: ev.is_published,
    is_planning: Boolean(ev.is_planning),
    repeat_rule: ev.repeat_rule ?? "none",
    price_type: isFree ? "free" : "paid",
    price_gbp: !isFree && typeof ev.price_gbp === "number" ? String(ev.price_gbp) : "",
  };
}

export default function WebsiteEventsClient() {
  const [events, setEvents] = useState<EventRow[]>([]);
  const [scheduleTime, setScheduleTime] = useState(Date.now);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editorError, setEditorError] = useState<string | null>(null);
  const editorErrorRef = useRef<HTMLParagraphElement>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [sort, setSort] = useState<SortOrder>("next");

  const [editorOpen, setEditorOpen] = useState(false);
  const [mode, setMode] = useState<"create" | "edit">("create");
  const [selected, setSelected] = useState<EventRow | null>(null);
  const [draft, setDraft] = useState<DraftEvent>(emptyDraft());
  const [saving, setSaving] = useState(false);

  const [uploadingCover, setUploadingCover] = useState(false);

  const [pendingAction, setPendingAction] = useState<{ event: EventRow; action: EventAction } | null>(null);
  const [applyingAction, setApplyingAction] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const load = async () => {
    try {
      setError(null);
      setLoading(true);

      const res = await fetch(WEBSITE_EVENTS_API, { cache: "no-store" });
      const json = await res.json();

      if (!res.ok) throw new Error(json?.error || "Failed to load events");
      setEvents(json.events || []);
    } catch (e: any) {
      setError(e?.message || "Something went wrong");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  useEffect(() => {
    if (editorError) editorErrorRef.current?.scrollIntoView({ block: "nearest" });
  }, [editorError]);

  useEffect(() => {
    const updateSchedule = () => setScheduleTime(Date.now());
    const interval = window.setInterval(updateSchedule, 30_000);
    window.addEventListener("focus", updateSchedule);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", updateSchedule);
    };
  }, []);

  const schedule = useMemo(() => {
    const now = new Date(scheduleTime);
    return events.map((event) => ({ event, occurrence: getOccurrenceInfo(event, now) }));
  }, [events, scheduleTime]);

  const visibleSections = useMemo(() => {
    const query = q.trim().toLocaleLowerCase("en-GB");
    const matches = schedule.filter(({ event, occurrence }) => (
      matchesFilter(event, occurrence, filter) &&
      [event.title, event.slug, event.location, event.description].some(
        (field) => field?.toLocaleLowerCase("en-GB").includes(query)
      )
    ));
    const statusFilter = SECTIONS.some(({ status }) => status === filter);

    return SECTIONS
      .filter(({ status }) => !statusFilter || status === filter)
      .map((section) => ({
        ...section,
        entries: matches.filter(({ occurrence }) => occurrence.status === section.status)
          .sort((a, b) => {
            if (sort === "title") return a.event.title.localeCompare(b.event.title, "en-GB");
            const aStart = a.occurrence.start.getTime() || 0;
            const bStart = b.occurrence.start.getTime() || 0;
            return sort === "latest" || section.status === "expired" ? bStart - aStart : aStart - bStart;
          }),
      }));
  }, [schedule, q, filter, sort]);

  const visibleCount = visibleSections.reduce((total, section) => total + section.entries.length, 0);
  const isSearching = q.trim().length > 0 || filter === "draft" || filter === "published" || filter === "planning";

  const openCreate = () => {
    setEditorError(null);
    setMode("create");
    setSelected(null);
    setDraft(emptyDraft());
    setEditorOpen(true);
  };

  const openEdit = (ev: EventRow) => {
    setEditorError(null);
    setMode("edit");
    setSelected(ev);
    setDraft(eventToDraft(ev));
    setEditorOpen(true);
  };

  const openCopy = (ev: EventRow) => {
    openCreate();
    setDraft({
      ...eventToDraft(ev),
      title: `${ev.title} (copy)`,
      start_date: "",
      start_time: "",
      end_date: "",
      end_time: "",
      is_published: false,
      ticket_url: "",
      website_url: "",
    });
  };

  const clearFilters = () => {
    setQ("");
    setFilter("all");
    setSort("next");
  };

  const closeEditor = () => {
    if (saving || uploadingCover) return;
    setEditorOpen(false);
    setSelected(null);
  };

  const requestAction = (event: EventRow, action: EventAction) => {
    setActionError(null);
    setPendingAction({ event, action });
  };

  const confirmAction = async () => {
    if (!pendingAction || applyingAction) return;

    const { event, action } = pendingAction;
    const deleting = action === "delete";
    setActionError(null);
    setApplyingAction(true);

    try {
      const res = await fetch(`${WEBSITE_EVENTS_API}/${encodeURIComponent(event.id)}`, {
        method: deleting ? "DELETE" : "PUT",
        ...(deleting ? {} : {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ is_published: action === "publish" }),
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json?.error || "The event could not be updated.");

      if (deleting) {
        setEvents((previous) => previous.filter(({ id }) => id !== event.id));
        setNotice(`Deleted “${event.title}”.`);
      } else {
        const updated: EventRow = json.event;
        setEvents((previous) => previous.map((row) => row.id === event.id ? updated : row));
        setNotice(`${action === "publish" ? "Published" : "Unpublished"} “${event.title}”.`);
      }
      setPendingAction(null);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "The event could not be updated.");
    } finally {
      setApplyingAction(false);
    }
  };

  const uploadCover = async (file: File) => {
    setEditorError(null);
    setUploadingCover(true);

    try {
      const fd = new FormData();
      fd.append("file", file);

      const res = await fetch(`${WEBSITE_EVENTS_API}/upload`, { method: "POST", body: fd });

      const text = await res.text();
      let json: any = {};
      try {
        json = JSON.parse(text);
      } catch {}

      if (!res.ok) {
        const msg =
          json?.error || `Upload failed (${res.status}). Response: ${text.slice(0, 120)}`;
        throw new Error(msg);
      }

      if (!json?.url) throw new Error("Upload succeeded but no URL returned.");

      setDraft((d) => ({ ...d, image_url: String(json.url) }));
    } catch (e: any) {
      setEditorError(e?.message || "Cover upload failed");
    } finally {
      setUploadingCover(false);
    }
  };

  const onSave = async () => {
    if (saving || uploadingCover) return;

    if (!draft.title.trim() || !draft.location.trim() || !draft.description.trim()) {
      setEditorError("Title, location and description are required.");
      return;
    }
    if (!draft.start_date.trim() || !draft.start_time.trim()) {
      setEditorError("Start date and start time are required.");
      return;
    }

    if (draft.price_type === "paid") {
      const price = Number(draft.price_gbp);
      if (!Number.isFinite(price) || price <= 0) {
        setEditorError("Enter a valid price for paid events (e.g. 5.00).");
        return;
      }
    }

    const startIso = localPartsToIso(draft.start_date, draft.start_time);
    if (!startIso) {
      setEditorError("Start date/time is invalid.");
      return;
    }

    let endIso: string | null = null;
    const hasEnd = draft.end_date.trim() || draft.end_time.trim();
    if (hasEnd) {
      if (!draft.end_date.trim() || !draft.end_time.trim()) {
        setEditorError("If you set an end time, you must set BOTH end date and end time.");
        return;
      }
      const iso = localPartsToIso(draft.end_date, draft.end_time);
      if (!iso) {
        setEditorError("End date/time is invalid.");
        return;
      }
      if (new Date(iso).getTime() < new Date(startIso).getTime()) {
        setEditorError("The end must be after the start.");
        return;
      }
      endIso = iso;
    }

    setSaving(true);
    setEditorError(null);

    try {
      const payload = {
        title: draft.title.trim(),
        description: draft.description.trim() || null,
        location: draft.location.trim() || null,
        start_at: startIso,
        end_at: endIso,

        image_url: draft.image_url.trim() || null,
        ticket_url: draft.ticket_url.trim() || null,
        website_url: draft.website_url.trim() || null,

        is_published: !!draft.is_published,
        is_planning: !!draft.is_planning,

        repeat_rule: draft.repeat_rule,
        price_type: draft.price_type,
        price_gbp:
          draft.price_type === "paid" && draft.price_gbp ? Number(draft.price_gbp) : 0,
        is_free: draft.price_type === "free",
      };

      const creating = mode === "create";
      if (!creating && !selected) return;
      const endpoint = selected
        ? `${WEBSITE_EVENTS_API}/${encodeURIComponent(selected.id)}`
        : WEBSITE_EVENTS_API;
      const res = await fetch(endpoint, {
        method: creating ? "POST" : "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json?.error || "The event could not be saved.");

      const event: EventRow = json.event;
      setEvents((previous) => creating
        ? [event, ...previous]
        : previous.map((row) => row.id === event.id ? event : row)
      );
      setEditorOpen(false);
      if (creating) clearFilters();
      setNotice(`${creating ? "Created" : "Saved"} “${event.title}”.`);
    } catch (e: any) {
      setEditorError(e?.message || "Save failed");
    } finally {
      setSaving(false);
    }
  };

  const activeAction = pendingAction?.action;
  const actionLabel = activeAction === "publish" ? "Publish" : activeAction === "unpublish" ? "Unpublish" : "Delete";

  return (
    <section className="w-full min-w-0 space-y-5 px-4 py-5 text-white sm:px-6 sm:py-8 2xl:px-8">
      <header className="rounded-3xl border border-white/10 bg-gradient-to-br from-violet-950/70 via-slate-900 to-slate-950 p-5 sm:p-7">
        <div className="flex flex-col justify-between gap-5 lg:flex-row lg:items-start">
          <div>
            <h1 className="text-3xl font-black tracking-tight sm:text-4xl">Website Events</h1>
            <p className="mt-2 text-sm text-slate-300">Plan, publish and manage events for the Burton Pride website.</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={load} disabled={loading} className={secondaryButton}>
              <RefreshCw size={16} aria-hidden="true" /> Refresh
            </button>
            <a href={TICKET_HUB} className={secondaryButton}>Ticket Hub</a>
            <button type="button" onClick={openCreate} disabled={loading} className={primaryButton}>
              <Plus size={17} aria-hidden="true" /> New event
            </button>
          </div>
        </div>
        <div className="mt-5 flex flex-wrap gap-x-5 gap-y-2 text-sm">
          <Link href="/events#events" target="_blank" rel="noreferrer" className="inline-flex items-center gap-2 text-violet-100 underline underline-offset-4">
            View public events <ExternalLink size={14} aria-hidden="true" />
          </Link>
          <Link href="/Admin/Dashboard/Windows-showcase/Entries" className="text-slate-300 underline underline-offset-4">
            Windows of Hope
          </Link>
        </div>
      </header>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 2xl:grid-cols-7" role="group" aria-label="Filter events by status">
        {FILTERS.map(({ id, label }) => (
          <button
            key={id}
            type="button"
            aria-pressed={filter === id}
            onClick={() => setFilter(id)}
            className={`rounded-2xl border px-4 py-3 text-left transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-violet-300 ${filter === id
              ? "border-violet-300 bg-violet-300/15"
              : "border-white/10 bg-slate-900/70 hover:bg-slate-800"}`}
          >
            <span className="block text-2xl font-bold tabular-nums">
              {loading && events.length === 0 ? "—" : schedule.filter(({ event, occurrence }) => matchesFilter(event, occurrence, id)).length}
            </span>
            <span className="text-sm text-slate-200">{label}</span>
          </button>
        ))}
      </div>

      <div className="flex flex-col gap-3 rounded-2xl border border-white/10 bg-slate-900/70 p-4 sm:flex-row sm:items-end">
        <label className="min-w-0 flex-1">
          <span className="mb-1.5 block text-sm font-semibold text-slate-200">Search events</span>
          <span className="relative block">
            <Search size={17} className="pointer-events-none absolute left-3 top-3 text-slate-400" aria-hidden="true" />
            <input
              type="search"
              value={q}
              onChange={(event) => setQ(event.target.value)}
              placeholder="Title, venue or description"
              className="w-full rounded-xl border border-white/15 bg-slate-950 py-2 pl-10 pr-3 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-violet-300"
            />
          </span>
        </label>
        <label>
          <span className="mb-1.5 block text-sm font-semibold text-slate-200">Sort by</span>
          <select
            value={sort}
            onChange={(event) => setSort(event.target.value as SortOrder)}
            className="w-full rounded-xl border border-white/15 bg-slate-950 px-3 py-2 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-violet-300"
          >
            <option value="next">Next occurrence</option>
            <option value="latest">Latest date first</option>
            <option value="title">Event name A–Z</option>
          </select>
        </label>
        {(q || filter !== "all" || sort !== "next") && (
          <button type="button" onClick={clearFilters} className={secondaryButton}>Reset filters</button>
        )}
      </div>

      {notice && <p role="status" className="rounded-xl border border-emerald-300/25 bg-emerald-400/10 px-4 py-3 text-sm text-emerald-100">{notice}</p>}
      {error && <p role="alert" className="rounded-xl border border-red-300/25 bg-red-400/10 px-4 py-3 text-sm text-red-100">{error}</p>}

      <div aria-busy={loading} className="space-y-5">
        <p className="text-sm text-slate-300" aria-live="polite">
          {loading ? "Loading events…" : `Showing ${visibleCount} of ${events.length} events`}
        </p>
        {(!loading || events.length > 0) && !error && visibleSections.map((section) => (
          <section
            key={section.status}
            aria-labelledby={`website-events-${section.status}`}
            className="min-w-0 rounded-2xl border border-white/10 bg-slate-950/65 p-4 sm:p-5"
          >
            <header className="mb-4 flex items-center gap-3">
              <span className={`inline-flex shrink-0 items-center justify-center rounded-xl border p-2.5 ${section.accent}`}>
                <section.icon size={20} aria-hidden="true" />
              </span>
              <h2 id={`website-events-${section.status}`} className="text-lg font-bold sm:text-xl">
                {section.title}
              </h2>
              <span className={`ml-auto rounded-full border px-2.5 py-1 text-sm font-semibold tabular-nums ${section.accent}`}>
                <span className="sr-only">Events in this section </span>
                {section.entries.length}
              </span>
            </header>
            {section.entries.length ? (
              <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,20rem),1fr))] gap-4">
                {section.entries.map(({ event, occurrence }) => (
                  <EventCard
                    key={event.id}
                    ev={event}
                    occurrence={occurrence}
                    disabled={loading}
                    onEdit={() => openEdit(event)}
                    onCopy={() => openCopy(event)}
                    onVisibilityChange={() => requestAction(event, event.is_published ? "unpublish" : "publish")}
                    onDelete={() => requestAction(event, "delete")}
                  />
                ))}
              </div>
            ) : (
              <p className="rounded-xl border border-dashed border-white/15 px-4 py-3 text-sm text-slate-300">
                {isSearching ? "No matching events in this section." : section.empty}
              </p>
            )}
          </section>
        ))}
      </div>

      {editorOpen && (
        <EventDialog headingId="website-event-editor-title" onClose={closeEditor} wide>
          <div className="sticky top-0 z-10 flex items-center justify-between gap-3 border-b border-white/10 bg-slate-950 px-4 py-4 sm:px-6">
            <h2 id="website-event-editor-title" className="text-xl font-bold sm:text-2xl">
              {mode === "create" ? "Create event" : "Edit event"}
            </h2>
            <button type="button" onClick={closeEditor} disabled={saving || uploadingCover} className={secondaryButton}>
              Close
            </button>
          </div>

          <form onSubmit={(event) => {
            event.preventDefault();
            void onSave();
          }}>
            <div className="grid gap-4 px-4 py-5 md:grid-cols-2 sm:px-6">
              <div className="min-w-0 space-y-4">
                <section className="min-w-0 space-y-4 rounded-2xl border border-white/10 bg-slate-900/75 p-4">
                  <h3 className="text-base font-bold text-white">Event details</h3>
                  <Field label="Title" required>
                    <input
                      aria-label="Title"
                      data-initial-focus
                      value={draft.title}
                      onChange={(e) => setDraft((d) => ({ ...d, title: e.target.value }))}
                      className="w-full rounded-2xl bg-white/5 border border-white/10 px-4 py-3 text-sm outline-none focus:border-white/20"
                      placeholder="e.g. Burton Pride Opening Night"
                    />
                  </Field>

                  <Field label="Location" required>
                    <input
                      aria-label="Location"
                      value={draft.location}
                      onChange={(e) => setDraft((d) => ({ ...d, location: e.target.value }))}
                      className="w-full rounded-2xl bg-white/5 border border-white/10 px-4 py-3 text-sm outline-none focus:border-white/20"
                      placeholder="e.g. Burton Town Centre"
                    />
                  </Field>

                  <Field label="Description" required>
                    <textarea
                      aria-label="Description"
                      value={draft.description}
                      onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))}
                      className="w-full min-h-[110px] rounded-2xl bg-white/5 border border-white/10 px-4 py-3 text-sm outline-none focus:border-white/20"
                      placeholder="Short details about the event…"
                    />
                  </Field>
                </section>
                <section className="min-w-0 space-y-4 rounded-2xl border border-white/10 bg-slate-900/75 p-4">
                  <h3 className="text-base font-bold text-white">Schedule and pricing</h3>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <Field label="Start date" required>
                      <div className="space-y-2">
                        <input
                          type="date"
                          aria-label="Start date"
                          value={draft.start_date}
                          onChange={(e) => setDraft((d) => ({ ...d, start_date: e.target.value }))}
                          className="w-full rounded-2xl bg-white/5 border border-white/10 px-4 py-3 text-sm outline-none focus:border-white/20"
                        />
                        <input
                          type="time"
                          aria-label="Start time"
                          value={draft.start_time}
                          onChange={(e) => setDraft((d) => ({ ...d, start_time: e.target.value }))}
                          className="w-full rounded-2xl bg-white/5 border border-white/10 px-4 py-3 text-sm outline-none focus:border-white/20"
                        />
                      </div>
                    </Field>

                    <Field label="End date">
                      <div className="space-y-2">
                        <input
                          type="date"
                          aria-label="End date"
                          value={draft.end_date}
                          onChange={(e) => setDraft((d) => ({ ...d, end_date: e.target.value }))}
                          className="w-full rounded-2xl bg-white/5 border border-white/10 px-4 py-3 text-sm outline-none focus:border-white/20"
                        />
                        <input
                          type="time"
                          aria-label="End time"
                          value={draft.end_time}
                          onChange={(e) => setDraft((d) => ({ ...d, end_time: e.target.value }))}
                          className="w-full rounded-2xl bg-white/5 border border-white/10 px-4 py-3 text-sm outline-none focus:border-white/20"
                        />
                        <div className="text-[11px] text-white/55">
                          Set an end date and time so the editor can show when the event is live.
                        </div>
                      </div>
                    </Field>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <Field label="Repeat">
                      <select
                        aria-label="Repeat"
                        value={draft.repeat_rule}
                        onChange={(e) =>
                          setDraft((d) => ({
                            ...d,
                            repeat_rule: e.target.value as RepeatRule,
                          }))
                        }
                        className="w-full rounded-2xl bg-white/5 border border-white/10 px-4 py-3 text-sm outline-none focus:border-white/20"
                      >
                        <option className="text-black" value="none">
                          No repeat
                        </option>
                        <option className="text-black" value="daily">
                          Daily
                        </option>
                        <option className="text-black" value="weekly">
                          Weekly
                        </option>
                        <option className="text-black" value="biweekly">
                          Every 2 weeks
                        </option>
                        <option className="text-black" value="triweekly">
                          Every 3 weeks
                        </option>
                        <option className="text-black" value="monthly">
                          Monthly
                        </option>
                      </select>
                    </Field>

                    <Field label="Price">
                      <div className="flex gap-2">
                        <button
                          type="button"
                          aria-pressed={draft.price_type === "free"}
                          onClick={() => setDraft((d) => ({ ...d, price_type: "free", price_gbp: "" }))}
                          className={[
                            "flex-1 rounded-2xl px-3 py-3 text-sm font-semibold border transition cursor-pointer",
                            draft.price_type === "free"
                              ? "bg-white text-black border-white"
                              : "bg-white/5 text-white/80 border-white/10 hover:bg-white/10",
                          ].join(" ")}
                        >
                          Free
                        </button>

                        <button
                          type="button"
                          aria-pressed={draft.price_type === "paid"}
                          onClick={() => setDraft((d) => ({ ...d, price_type: "paid" }))}
                          className={[
                            "flex-1 rounded-2xl px-3 py-3 text-sm font-semibold border transition cursor-pointer",
                            draft.price_type === "paid"
                              ? "bg-white text-black border-white"
                              : "bg-white/5 text-white/80 border-white/10 hover:bg-white/10",
                          ].join(" ")}
                        >
                          Paid
                        </button>
                      </div>
                    </Field>
                  </div>

                  {draft.price_type === "paid" ? (
                    <Field label="Price (GBP)" required>
                      <input
                        aria-label="Price (GBP)"
                        value={draft.price_gbp}
                        onChange={(e) =>
                          setDraft((d) => ({
                            ...d,
                            price_gbp: e.target.value.replace(/[^\d.]/g, ""),
                          }))
                        }
                        className="w-full rounded-2xl bg-white/5 border border-white/10 px-4 py-3 text-sm outline-none focus:border-white/20"
                        placeholder="e.g. 5.00"
                        inputMode="decimal"
                      />
                    </Field>
                  ) : null}
                </section>
              </div>
              <div className="min-w-0 space-y-4">
                <section className="min-w-0 space-y-4 rounded-2xl border border-white/10 bg-slate-900/75 p-4">
                  <h3 className="text-base font-bold text-white">Cover and links</h3>
                  <Field label="Cover picture">
                    <div className="rounded-2xl bg-white/5 border border-white/10 p-3">
                      {draft.image_url ? (
                        <div className="space-y-2">
                          <div className="text-xs text-white/70">Cover uploaded ✅</div>
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img
                            src={draft.image_url}
                            alt="Cover preview"
                            className="w-full h-32 object-cover rounded-xl border border-white/10"
                          />
                        </div>
                      ) : (
                        <div className="text-xs text-white/60">Upload an image for the event cover.</div>
                      )}

                      <div className="mt-3 flex flex-wrap items-center gap-2">
                        <input
                          type="file"
                          aria-label="Cover picture"
                          accept="image/*"
                          disabled={uploadingCover || saving}
                          onChange={(e) => {
                            const f = e.target.files?.[0];
                            if (f) uploadCover(f);
                            e.currentTarget.value = "";
                          }}
                          className="block min-w-0 flex-1 text-sm text-white/80
                                     file:mr-3 file:rounded-xl file:border-0
                                     file:bg-white file:text-black
                                     file:px-3 file:py-2 file:text-sm file:font-semibold
                                     hover:file:bg-white/90"
                        />

                        {draft.image_url ? (
                          <button
                            type="button"
                            onClick={() => setDraft((d) => ({ ...d, image_url: "" }))}
                            disabled={uploadingCover || saving}
                            className="rounded-xl px-3 py-2 text-sm font-semibold bg-white/10 hover:bg-white/15 transition border border-white/10 disabled:opacity-60 cursor-pointer"
                          >
                            Remove
                          </button>
                        ) : null}
                      </div>

                      {uploadingCover ? <div className="mt-2 text-xs text-white/60">Uploading…</div> : null}
                    </div>
                  </Field>
                  <Field label="External ticket URL (optional)">
                    <input
                      aria-label="Ticket URL"
                      value={draft.ticket_url}
                      onChange={(e) => setDraft((d) => ({ ...d, ticket_url: e.target.value }))}
                      className="w-full rounded-2xl bg-white/5 border border-white/10 px-4 py-3 text-sm outline-none focus:border-white/20"
                      placeholder="https://..."
                    />
                    <p className="mt-2 text-xs text-slate-300">For Burton Pride bookings, save the event and use its Tickets button to set up the public booking page.</p>
                  </Field>
                  <Field label="Website URL (optional)">
                    <input
                      aria-label="Website URL"
                      value={draft.website_url}
                      onChange={(e) => setDraft((d) => ({ ...d, website_url: e.target.value }))}
                      className="w-full rounded-2xl bg-white/5 border border-white/10 px-4 py-3 text-sm outline-none focus:border-white/20"
                      placeholder="https://..."
                    />
                  </Field>
                </section>
                <section className="min-w-0 space-y-4 rounded-2xl border border-white/10 bg-slate-900/75 p-4">
                  <h3 className="text-base font-bold text-white">Publishing</h3>
                  <label className="flex items-center gap-3 rounded-2xl border border-white/10 bg-white/5 px-4 py-3">
                    <input
                      type="checkbox"
                      checked={draft.is_published}
                      onChange={(e) => setDraft((d) => ({ ...d, is_published: e.target.checked }))}
                      className="h-4 w-4"
                    />
                    <div>
                      <div className="text-sm font-semibold">Published</div>
                      <div className="text-xs text-white/60">
                        Toggle whether this event is visible on the public site.
                      </div>
                    </div>
                  </label>

                  <label
                    className={[
                      "flex items-start gap-3 rounded-2xl border px-4 py-4 transition",
                      draft.is_planning
                        ? "border-amber-400/30 bg-amber-500/10"
                        : "border-white/10 bg-white/5",
                    ].join(" ")}
                  >
                    <input
                      type="checkbox"
                      checked={draft.is_planning}
                      onChange={(e) => setDraft((d) => ({ ...d, is_planning: e.target.checked }))}
                      className="mt-0.5 h-4 w-4"
                    />
                    <div>
                      <div className="text-sm font-semibold">Still in planning</div>
                      <div className="mt-1 text-xs text-white/65">
                        Show a notice on the public listing that details may change once this event is published.
                      </div>
                    </div>
                  </label>
                </section>
              </div>
            </div>

            {editorError && (
              <p ref={editorErrorRef} role="alert" className="mx-4 mb-4 scroll-mb-24 rounded-xl border border-red-300/25 bg-red-400/10 px-4 py-3 text-sm text-red-100">{editorError}</p>
            )}

            <div className="sticky bottom-0 flex flex-wrap items-center justify-end gap-2 border-t border-white/10 bg-slate-950 px-4 py-4 sm:px-6">
              <button
                type="button"
                onClick={closeEditor}
                disabled={saving || uploadingCover}
                className="rounded-xl px-4 py-2 text-sm font-semibold bg-white/10 hover:bg-white/15 transition border border-white/10 disabled:opacity-60 cursor-pointer"
              >
                Cancel
              </button>

              <button
                type="submit"
                disabled={saving || uploadingCover}
                className={primaryButton}
              >
                {saving ? "Saving…" : mode === "create" ? "Create" : "Save changes"}
              </button>
            </div>
          </form>
        </EventDialog>
      )}

      {pendingAction && (
        <EventDialog
          headingId="website-event-action-title"
          onClose={() => { if (!applyingAction) setPendingAction(null); }}
        >
          <h2 id="website-event-action-title" className="text-xl font-bold">{actionLabel} event?</h2>
          <p className="mt-3 text-sm text-slate-300">
            {activeAction === "publish" && `“${pendingAction.event.title}” will be published to the public events listing.`}
            {activeAction === "unpublish" && `“${pendingAction.event.title}” will be removed from the public listing and kept as a draft.`}
            {activeAction === "delete" && `“${pendingAction.event.title}” will be permanently deleted.`}
          </p>
          {actionError && <p role="alert" className="mt-3 text-sm text-red-200">{actionError}</p>}
          <div className="mt-5 flex flex-wrap justify-end gap-2">
            <button type="button" disabled={applyingAction} onClick={() => setPendingAction(null)} className={secondaryButton}>Cancel</button>
            <button
              type="button"
              disabled={applyingAction}
              onClick={confirmAction}
              className={activeAction === "delete" ? `${secondaryButton} !border-red-300/35 !bg-red-950 hover:!bg-red-900` : primaryButton}
            >
              {applyingAction ? "Saving…" : actionLabel}
            </button>
          </div>
        </EventDialog>
      )}
    </section>
  );
}

function EventCard({ ev, occurrence, disabled, onEdit, onCopy, onVisibilityChange, onDelete }: {
  ev: EventRow;
  occurrence: OccurrenceInfo;
  disabled: boolean;
  onEdit: () => void;
  onCopy: () => void;
  onVisibilityChange: () => void;
  onDelete: () => void;
}) {
  const { start, end, status } = occurrence;
  const startLabel = Number.isFinite(start.getTime()) ? eventDateTime.format(start) : "Date unavailable";
  const endLabel = end && Number.isFinite(end.getTime()) ? eventDateTime.format(end) : null;
  const ticketUrl = httpUrl(ev.ticket_url);
  const websiteUrl = httpUrl(ev.website_url);
  const coverUrl = httpUrl(ev.image_url) ?? (ev.image_url?.startsWith("/") && !ev.image_url.startsWith("//") ? ev.image_url : null);

  return (
    <article className="flex min-w-0 flex-col rounded-2xl border border-white/10 bg-slate-900/80 p-4">
      <div className="flex min-w-0 gap-4">
        <div className="flex h-20 w-20 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-violet-300/10 text-violet-200 sm:h-24 sm:w-24">
          {coverUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={coverUrl} alt="" loading="lazy" className="h-full w-full object-cover" />
          ) : (
            <CalendarDays size={27} aria-hidden="true" />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="break-words text-lg font-bold leading-tight">{ev.title}</h3>
          <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs">
            <Badge published={ev.is_published} />
            <span className={`rounded-full border px-2 py-1 ${status === "expired"
              ? "border-white/15 text-slate-300"
              : status === "ongoing"
                ? "border-emerald-300/30 bg-emerald-400/10 text-emerald-100"
                : "border-violet-300/30 bg-violet-400/10 text-violet-100"}`}>
              {status === "expired" ? "Past" : status === "ongoing" ? "Live now" : "Upcoming"}
            </span>
            {ev.is_planning && <span className="rounded-full border border-amber-300/25 bg-amber-400/10 px-2 py-1 text-amber-100">In planning</span>}
          </div>
          <p className="mt-2 text-sm text-slate-200">
            {occurrence.isNextOccurrence && "Next occurrence · "}{startLabel}{endLabel && ` – ${endLabel}`}
          </p>
          {ev.location && <p className="mt-1 break-words text-sm text-slate-300">{ev.location}</p>}
        </div>
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-slate-300">
        <span className="font-semibold text-white">{formatPrice(ev)}</span>
        {ev.repeat_rule && ev.repeat_rule !== "none" && <span>{repeatLabel(ev.repeat_rule)}</span>}
        {ticketUrl && <a href={ticketUrl} target="_blank" rel="noreferrer" className="text-violet-100 underline underline-offset-4">Tickets</a>}
        {websiteUrl && <a href={websiteUrl} target="_blank" rel="noreferrer" className="text-violet-100 underline underline-offset-4">Event website</a>}
      </div>
      {ev.description && <p className="mt-2 line-clamp-2 break-words text-sm text-slate-300">{ev.description}</p>}
      <div className="mt-auto pt-4">
        <div className="flex flex-wrap gap-2 border-t border-white/10 pt-3">
          <button type="button" onClick={onEdit} disabled={disabled} className={secondaryButton}>Edit</button>
          {(!ev.repeat_rule || ev.repeat_rule === "none") &&
            <a href={`${TICKET_HUB}?event=${encodeURIComponent(ev.id)}`} className={secondaryButton}>Tickets</a>}
          <button type="button" onClick={onCopy} disabled={disabled} className={secondaryButton}>
            <Copy size={15} aria-hidden="true" /> Duplicate
          </button>
          <button type="button" onClick={onVisibilityChange} disabled={disabled} className={secondaryButton}>
            {ev.is_published ? "Unpublish" : "Publish"}
          </button>
          <button type="button" onClick={onDelete} disabled={disabled} className={`${secondaryButton} ml-auto text-red-200`}>Delete</button>
        </div>
      </div>
    </article>
  );
}

function Badge({ published }: { published: boolean }) {
  return (
    <span
      className={[
        "text-[11px] px-2 py-1 rounded-full border",
        published
          ? "border-green-400/30 text-green-200 bg-green-500/10"
          : "border-yellow-400/30 text-yellow-200 bg-yellow-500/10",
      ].join(" ")}
    >
      {published ? "Published" : "Draft"}
    </span>
  );
}

function Field({
  label,
  required,
  children,
}: {
  label: string;
  required?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div>
      <div className="text-xs text-white/70 mb-2">
        {label} {required ? <span className="text-red-200">*</span> : null}
      </div>
      {children}
    </div>
  );
}

function EventDialog({ headingId, onClose, wide = false, children }: {
  headingId: string;
  onClose: () => void;
  wide?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    dialog.showModal();
    dialog.querySelector<HTMLElement>("[data-initial-focus]")?.focus({ preventScroll: true });
    return () => dialog.close();
  }, []);

  return (
    <dialog
      ref={ref}
      aria-labelledby={headingId}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      className={`fixed inset-0 m-auto max-h-[calc(100dvh_-_1.5rem)] w-[calc(100%_-_1rem)] overflow-y-auto overscroll-contain rounded-2xl border border-white/15 bg-slate-950 text-white shadow-2xl backdrop:bg-black/75 sm:max-h-[90dvh] sm:w-[calc(100%_-_2rem)] ${wide ? "max-w-5xl" : "max-w-lg p-5"}`}
    >
      {children}
    </dialog>
  );
}
