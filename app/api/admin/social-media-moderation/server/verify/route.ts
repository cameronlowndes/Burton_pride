import { NextRequest } from "next/server";
import { requireModerationOperation } from "@/lib/moderation/access";
import {
  attempt,
  audit,
  body,
  errorResponse,
  fail,
  controlPasswordStatus,
  json,
  requireServiceRevision,
  sameOrigin,
  verifyTotp,
} from "@/lib/moderation/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  try {
    sameOrigin(request);
    const admin = await requireModerationOperation("verifyControl");
    const { action, generation, code } = await body(request);
    if (
      typeof action !== "string" || !["stop", "restart", "refresh"].includes(action) ||
      typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0
    ) {
      await audit(admin, "verify", "invalid_command");
      fail("Invalid command or service revision.");
    }
    await attempt(admin, action + ":verify");
    await requireServiceRevision(admin, action, generation);
    const password = await controlPasswordStatus();
    if (!password.configured) {
      await audit(admin, action, "password_unconfigured");
      fail("Ask a Main Admin to set the moderation verification password on the Server page.", 503);
    }
    if (password.requiresRotation && admin.role !== "main_admin") {
      await audit(admin, action, "password_rotation_required");
      fail("A Main Admin must set a dedicated moderation verification password.", 403, "password_rejected");
    }
    const result = await verifyTotp(admin, action, generation, code);
    return json({ ok: true, ...result });
  } catch (error) {
    return errorResponse(error);
  }
}
