import "server-only";

import { NextResponse } from "next/server";
import { getCurrentAdminPermissions } from "@/lib/adminPermissions";
import { supabaseAdmin } from "@/lib/supabase/supabaseAdmin";
import { formDefinitionSchema, idSchema, type BookingSource } from "./schema";

export async function applicationFormsAccess() {
  const admin = await getCurrentAdminPermissions();
  const keys = admin?.permissionKeys ?? [];
  const hasEventHub = keys.includes("event_hub:view");
  const canManage = hasEventHub && keys.includes("event_hub:applications:manage");
  const canView = hasEventHub && (canManage || keys.includes("event_hub:applications:view"));
  return { admin, canManage, canView };
}

export async function getPublishedForm(id: string) {
  if (!idSchema.safeParse(id).success) return null;
  const { data, error } = await supabaseAdmin
    .from("event_application_forms")
    .select("id, event_id, published_version, published_schema, burton_pride_events!inner(id)")
    .eq("id", id)
    .eq("status", "published")
    .eq("burton_pride_events.is_active", true)
    .not("burton_pride_events.is_locked", "is", true)
    .not("burton_pride_events.is_archived", "is", true)
    .maybeSingle();

  if (error) throw error;
  if (!data) return null;
  return { id: data.id as string, eventId: data.event_id as string, version: data.published_version as number, definition: formDefinitionSchema.parse(data.published_schema) };
}

export async function isPublishedBooking(source: BookingSource, eventId: string) {
  const form = await getPublishedForm(source.id);
  return form?.definition.kind === "stalls_vendors" && form.eventId === eventId && form.version === source.version;
}

export function formJson(body: object, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" },
  });
}

export function databaseError(error: unknown, action: string) {
  console.error("Event Hub application forms", action, {
    code: error && typeof error === "object" && "code" in error ? error.code : undefined,
  });
  return formJson({ error: "The application forms service could not complete this request. Try again shortly." }, 500);
}

export async function readFormJson(request: Request): Promise<unknown> {
  const contentType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (contentType !== "application/json" || !request.body) return null;

  const reader = request.body.getReader();
  const buffer = new Uint8Array(512 * 1024);
  let length = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length)));
      if (length + value.byteLength > buffer.length) {
        await reader.cancel();
        return null;
      }
      buffer.set(value, length);
      length += value.byteLength;
    }
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}
