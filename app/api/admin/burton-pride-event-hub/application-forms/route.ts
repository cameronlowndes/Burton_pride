import type { NextRequest } from "next/server";
import { z } from "zod";
import { supabaseAdmin } from "@/lib/supabase/supabaseAdmin";
import { bookingAnswerLabels, isBookingDocument, type BookingResponse } from "@/lib/event-hub-app/application-forms/booking";
import { formDefinitionSchema, idSchema } from "@/lib/event-hub-app/application-forms/schema";
import { applicationFormsAccess, databaseError, formJson, readFormJson } from "@/lib/event-hub-app/application-forms/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const scoped = { eventId: idSchema, id: idSchema, revision: z.number().int().positive().max(2147483647) };
const writeSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("create"), eventId: idSchema, id: idSchema, draft: formDefinitionSchema }),
  z.strictObject({ action: z.literal("save"), ...scoped, draft: formDefinitionSchema }),
  z.strictObject({ action: z.literal("publish"), ...scoped, draft: formDefinitionSchema }),
  z.strictObject({ action: z.literal("close"), ...scoped }),
]);

const responsePageSize = 20;

export async function GET(request: NextRequest) {
  const { admin, canView } = await applicationFormsAccess();
  if (!admin) return formJson({ error: "Sign in to the Admin Portal." }, 401);
  if (!canView) return formJson({ error: "You do not have permission to view application forms." }, 403);

  const params = request.nextUrl.searchParams;
  const event = idSchema.safeParse(params.get("eventId"));
  if (!event.success) return formJson({ error: "Select a valid event." }, 400);

  const formId = params.get("formId");
  if (!formId) {
    const { data, error } = await supabaseAdmin
      .from("event_application_forms")
      .select("id, draft, status, revision, published_version, has_unpublished_changes")
      .eq("event_id", event.data)
      .order("updated_at", { ascending: false })
      .order("id", { ascending: false });
    if (error) return databaseError(error, "list forms");
    return formJson({ forms: data });
  }

  const offset = z.coerce.number().int().min(0).max(1000000).safeParse(params.get("offset") ?? "0");
  if (!idSchema.safeParse(formId).success || !offset.success) {
    return formJson({ error: "Invalid application form or page." }, 400);
  }

  const form = await supabaseAdmin.from("event_application_forms")
    .select("id, draft").eq("event_id", event.data).eq("id", formId).maybeSingle();
  if (form.error) return databaseError(form.error, "find form");
  if (!form.data) return formJson({ error: "This form was not found for this event." }, 404);

  if (form.data.draft?.kind === "stalls_vendors") {
    const { data, error } = await supabaseAdmin.from("event_vendor_applications")
      .select([
        "id", "application_reference", "organisation_name", "application_type", "pitch_type", "application_status",
        "payment_status", "fee_pence", "created_at", "builder_form_version", ...Object.keys(bookingAnswerLabels),
      ].join(","))
      .eq("event_id", event.data)
      .eq("builder_form_id", formId)
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .range(offset.data, offset.data + responsePageSize);
    if (error) return databaseError(error, "list booking submissions");

    const bookings = (data as unknown as BookingResponse[]).slice(0, responsePageSize).map((row) => {
      const projectUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
      for (const key of Object.keys(bookingAnswerLabels) as (keyof typeof bookingAnswerLabels)[]) {
        if (!isBookingDocument(key)) continue;
        const field = key as "public_liability_document_url" | "food_hygiene_document_url" | "gas_safety_document_url" | "charity_or_cic_proof_url";
        const value = row[field];
        const prefix = projectUrl?.replace(/\/+$/, "") + "/storage/v1/object/public/event-vendor-documents/applications/";
        if (!value || !projectUrl || !value.startsWith(prefix)) row[field] = null;
      }
      return row;
    });
    return formJson({ bookings, nextOffset: data.length > responsePageSize ? offset.data + responsePageSize : null });
  }

  const { data, error } = await supabaseAdmin.from("event_application_responses")
    .select("id, form_version, form_snapshot, answers, submitted_at")
    .eq("form_id", formId)
    .order("submitted_at", { ascending: false })
    .order("id", { ascending: false })
    .range(offset.data, offset.data + responsePageSize);
  if (error) return databaseError(error, "list responses");
  return formJson({
    responses: data.slice(0, responsePageSize),
    nextOffset: data.length > responsePageSize ? offset.data + responsePageSize : null,
  });
}

export async function POST(request: NextRequest) {
  const { admin, canManage } = await applicationFormsAccess();
  if (!admin) return formJson({ error: "Sign in to the Admin Portal." }, 401);
  if (!canManage) return formJson({ error: "You do not have permission to change application forms." }, 403);

  const parsed = writeSchema.safeParse(await readFormJson(request));
  if (!parsed.success) return formJson({ error: "Check the form details and try again." }, 400);

  const input = parsed.data;
  const { data, error } = await supabaseAdmin.rpc("save_event_application_form", {
    p_event_id: input.eventId,
    p_form_id: input.id,
    p_revision: "revision" in input ? input.revision : null,
    p_action: input.action,
    p_draft: "draft" in input ? input.draft : null,
    p_actor: admin.id,
  });
  if (error) return databaseError(error, input.action);
  if (data?.form) {
    const { id, draft, status, revision, published_version, has_unpublished_changes } = data.form;
    return formJson({ form: { id, draft, status, revision, published_version, has_unpublished_changes } },
      input.action === "create" ? 201 : 200);
  }
  switch (data?.code) {
    case "event_unavailable":
      return formJson({ error: "The event must be active and unlocked to change forms." }, 409);
    case "stale":
      return formJson({ error: "This form has changed. Copy any unsaved edits, then use Reload forms before trying again." }, 409);
    case "kind_conflict":
      return formJson({ error: "Create a new draft to use another form template." }, 409);
    case "not_found":
      return formJson({ error: "This form was not found for this event." }, 404);
    case "empty":
      return formJson({ error: "Add at least one question before publishing." }, 400);
    default:
      return formJson({ error: "The form could not be saved." }, 400);
  }
}
