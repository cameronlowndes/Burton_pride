export const EVENT_HUB_PATH = "/Admin/EventHub";
export const LEGACY_EVENT_HUB_PATH = "/Admin/BurtonPrideEventHub";
export const EVENT_HUB_PATHS = {
  applicationBuilder: `${EVENT_HUB_PATH}/ApplicationBuilder`,
  applicationHub: `${EVENT_HUB_PATH}/ApplicationHub`,
  auditLog: `${EVENT_HUB_PATH}/AuditLog`,
  checklist: `${EVENT_HUB_PATH}/Checklist`,
  contacts: `${EVENT_HUB_PATH}/Contacts`,
  documents: `${EVENT_HUB_PATH}/Documents`,
  eventManagement: `${EVENT_HUB_PATH}/EventManagement`,
  termsHub: `${EVENT_HUB_PATH}/TermsHub`,
  ticketHub: `${EVENT_HUB_PATH}/TicketHub`,
  websiteEvents: `${EVENT_HUB_PATH}/WebsiteEvents`,
} as const;

const supportedPages = new Map(
  Object.values(EVENT_HUB_PATHS).map((path) => [path.slice(EVENT_HUB_PATH.length + 1).toLowerCase(), path]),
);
supportedPages.set("burtonprideeventmanagement", EVENT_HUB_PATHS.eventManagement);
supportedPages.set("eventplanning", EVENT_HUB_PATHS.eventManagement);

export function isEventHubPath(href: string) {
  return /^\/admin\/(?:eventhub|burtonprideeventhub)(?:\/|[?#]|$)/i.test(href);
}

export function eventHubContactPath(contactId: string) {
  return `${EVENT_HUB_PATHS.contacts}?${new URLSearchParams({ contact_id: contactId })}`;
}

/** Upgrade stored links and old bookmarks without changing unrelated routes. */
export function canonicalEventHubHref(href: string) {
  if (!isEventHubPath(href)) return href;

  const suffixIndex = href.search(/[?#]/);
  const pathname = suffixIndex < 0 ? href : href.slice(0, suffixIndex);
  const suffix = suffixIndex < 0 ? "" : href.slice(suffixIndex);
  const parts = pathname.replace(/\/+$/, "").split("/");
  const segment = parts[3];
  if (!segment) return EVENT_HUB_PATH + suffix;

  const page = supportedPages.get(segment.toLowerCase());
  if (!page) return href;

  const remaining = parts.slice(4);
  if (page === EVENT_HUB_PATHS.contacts && remaining.length === 1 && /^[\w-]+$/.test(remaining[0])) {
    const fragmentIndex = suffix.indexOf("#");
    const query = fragmentIndex < 0 ? suffix : suffix.slice(0, fragmentIndex);
    const fragment = fragmentIndex < 0 ? "" : suffix.slice(fragmentIndex);
    const params = new URLSearchParams(query);
    params.set("contact_id", remaining[0]);
    return `${page}?${params}${fragment}`;
  }

  return remaining.length ? href : page + suffix;
}
