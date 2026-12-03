import type { NextRequest } from "next/server";
import { supabaseAdmin } from "@/lib/supabase/supabaseAdmin";
import { formDefinitionSchema, idSchema, submissionSchema, validateAnswers } from "@/lib/event-hub-app/application-forms/schema";
import { databaseError, formJson, getPublishedForm, readFormJson } from "@/lib/event-hub-app/application-forms/server";

export const runtime = "nodejs";

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!idSchema.safeParse(id).success) return formJson({ error: "This form is unavailable." }, 404);
  // Browsers report the actual page origin even if a proxy rewrites the request URL.
  const fetchSite = request.headers.get("sec-fetch-site");
  const sameOrigin = fetchSite === null
    ? request.headers.get("origin") === request.nextUrl.origin
    : fetchSite === "same-origin";
  if (!sameOrigin) return formJson({ error: "Open this form on the Burton Pride website to submit it." }, 403);
  const parsed = submissionSchema.safeParse(await readFormJson(request));
  if (!parsed.success || parsed.data.website) return formJson({ error: "Check your answers and try again." }, 400);

  try {
    const input = parsed.data;
    const live = await getPublishedForm(id);
    let definition = live?.version === input.version ? live.definition : null;

    if (!definition) {
      const { data, error } = await supabaseAdmin.from("event_application_responses")
        .select("form_snapshot")
        .eq("form_id", id)
        .eq("id", input.submissionId)
        .eq("form_version", input.version)
        .maybeSingle();
      if (error) throw error;
      if (data) definition = formDefinitionSchema.parse(data.form_snapshot);
    }
    if (!definition || definition.kind === "stalls_vendors") {
      return formJson({
        error: live ? "This form was updated. Reload the page to see the new questions." : "This form is no longer accepting applications.",
      }, 409);
    }

    const { values, errors, hasUnknownAnswers } = validateAnswers(definition, input.answers);
    if (hasUnknownAnswers || Object.keys(errors).length) {
      return formJson({ error: "Check the highlighted answers and try again.", fieldErrors: errors }, 400);
    }

    const { data, error } = await supabaseAdmin.rpc("submit_event_application_form", {
      p_form_id: id,
      p_version: input.version,
      p_submission_id: input.submissionId,
      p_answers: values,
    });
    if (error) throw error;
    if (data?.id) return formJson({ reference: data.id }, 201);
    if (data?.code === "reference_conflict") {
      return formJson({ error: "This application reference was already used. Reload the page before starting a new application." }, 409);
    }
    return formJson({
      error: data?.code === "stale"
        ? "This form was updated. Reload the page to see the new questions."
        : "This form is no longer accepting applications.",
    }, 409);
  } catch (error) {
    return databaseError(error, "submit application");
  }
}
