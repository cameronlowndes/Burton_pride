export const TICKET_HUB = "/Admin/EventHub/TicketHub";
export const TICKET_ADMIN_API = "/api/admin/burton-pride-event-hub/tickets";
export const publicTicketsPath = (eventId: string) => `/events/tickets/${encodeURIComponent(eventId)}`;
export const publicTicketsApi = (eventId: string) => `/api/event-tickets/${encodeURIComponent(eventId)}`;
