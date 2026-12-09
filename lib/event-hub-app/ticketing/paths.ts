import { EVENT_HUB_PATHS } from "../paths";

export const TICKET_HUB = EVENT_HUB_PATHS.ticketHub;
export const TICKET_ADMIN_API = "/api/admin/burton-pride-event-hub/tickets";
export const publicTicketsPath = (eventId: string) => `/events/tickets/${encodeURIComponent(eventId)}`;
export const publicTicketsApi = (eventId: string) => `/api/event-tickets/${encodeURIComponent(eventId)}`;
