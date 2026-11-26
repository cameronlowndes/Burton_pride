import bcrypt from "bcryptjs";
import { NextRequest } from "next/server";
import { requireModerationOperation } from "@/lib/moderation/access";
import {
  attempt, audit, body, db, errorResponse, fail, hash, isControlPassword, json, matchesSharedWebsitePassword, sameOrigin, verifyTotp,
} from "@/lib/moderation/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  try {
    sameOrigin(request);
    const admin = await requireModerationOperation("manageControlPassword");
    const { password, confirmation, code } = await body(request);
    await attempt(admin, "control_password");
    if (!isControlPassword(password) || password.trim().length < 12 || password !== confirmation) {
      await audit(admin, "control_password", "invalid_password_input");
      fail("Enter and confirm a password of at least 12 characters and at most 72 UTF-8 bytes.");
    }
    const { proof } = await verifyTotp(admin, "control_password", null, code);
    if (await matchesSharedWebsitePassword(password)) {
      await audit(admin, "control_password", "shared_website_password_rejected");
      fail("Choose a different password from the shared website verification password.");
    }
    const { data, error } = await db.rpc("moderation_set_control_password", {
      p_admin: admin.id,
      p_session: admin.security_session_id,
      p_device: admin.trusted_device_id,
      p_proof: hash(proof),
      p_hash: await bcrypt.hash(password, 12),
    });
    if (error) {
      await audit(admin, "control_password", "rotation_error");
      fail("The moderation verification password update could not be confirmed.", 503);
    }
    if (data !== true) fail("Your session or verification expired. Start again.", 403);
    return json({ ok: true });
  } catch (error) {
    return errorResponse(error);
  }
}
