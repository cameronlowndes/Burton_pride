import "server-only";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { requireModeration, type ModerationActor, type ModerationPermission } from "./access";
import bcrypt from "bcryptjs";
import { supabaseAdmin as db } from "@/lib/supabase/supabaseAdmin";
import { createClient } from "@/lib/supabase/server";
export { db };
export function fail(message: string, status = 400, code?: string): never {
  throw Object.assign(new Error(message), { status, code });
}
export function json(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: {
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      Vary: "Cookie, Authorization",
    },
  });
}
export function errorResponse(error: unknown) {
  const e = error as { status?: number; message?: string; code?: string };
  return json(
    {
      ok: false,
      code: e.status ? e.code : undefined,
      error: e.status
        ? e.message
        : "Moderation service unavailable. Check database migrations and server configuration.",
    },
    e.status || 503,
  );
}
export const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export async function access(permission: ModerationPermission) {
  return requireModeration(permission);
}
const CONTROL_PASSWORD_KEY = "moderation_control";

export function isControlPassword(password: unknown): password is string {
  return typeof password === "string" && password.length > 0 && !bcrypt.truncates(password);
}

async function readControlCredentials() {
  const { data, error } = await db.from("admin_delete_settings").select("action_key,password_hash")
    .in("action_key", [CONTROL_PASSWORD_KEY, "delete_all_donations"]);
  if (error) fail("The moderation verification password setting is unavailable.", 503);
  const control = data.find((row) => row.action_key === CONTROL_PASSWORD_KEY)?.password_hash;
  const legacy = data.find((row) => row.action_key === "delete_all_donations")?.password_hash;
  return {
    control: typeof control === "string" && /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(control) ? control : null,
    legacy: typeof legacy === "string" ? legacy : null,
  };
}

export async function controlPasswordStatus() {
  const { control, legacy } = await readControlCredentials();
  return { configured: control !== null, requiresRotation: control !== null && control === legacy };
}

export async function matchesSharedWebsitePassword(password: string) {
  const { legacy } = await readControlCredentials();
  return legacy !== null && await bcrypt.compare(password, legacy);
}

export async function verifyControlPassword(password: string, admin: ModerationActor, action: string) {
  const { control, legacy } = await readControlCredentials();
  if (!control) {
    await audit(admin, action, "password_unconfigured");
    fail("Ask a Main Admin to set the moderation verification password on the Server page.", 503);
  }
  if (!(await bcrypt.compare(password, control))) return null;
  if (admin.role !== "main_admin" && legacy && await bcrypt.compare(password, legacy)) {
    await audit(admin, action, "password_rotation_required");
    fail("A Main Admin must set a dedicated moderation verification password.", 403, "password_rejected");
  }
  return hash(control);
}

export async function requireServiceRevision(admin: ModerationActor, action: string, generation: number) {
  const { data, error } = await db.from("moderation_service").select("enabled,generation")
    .eq("id", true).single();
  if (error || !data) fail("Service state is unavailable.", 503);
  if (data.generation !== generation || data.enabled !== (action !== "start")) {
    await audit(admin, action, data.generation !== generation ? "revision_changed" : "state_changed");
    fail("Service state changed. Review the updated dashboard before trying again.", 409, "revision_changed");
  }
}

export async function claimControlProof(
  admin: ModerationActor, action: string, generation: number, proof: string,
) {
  const claim = hash(randomBytes(32).toString("hex"));
  const now = new Date().toISOString();
  const { data, error } = await db.from("moderation_proofs")
    .update({ consumed_at: now, claim_hash: claim })
    .eq("proof_hash", hash(proof))
    .eq("admin_id", admin.id)
    .eq("session_id", admin.security_session_id)
    .eq("device_id", admin.trusted_device_id)
    .eq("action", action)
    .eq("generation", generation)
    .is("consumed_at", null)
    .gt("expires_at", now)
    .select("proof_hash").maybeSingle();
  if (error) fail("Verification storage is unavailable.", 503);
  if (!data) {
    await audit(admin, action, "proof_rejected");
    fail("Verification expired or was already used. Enter a new Authenticator code.", 403, "proof_rejected");
  }
  return claim;
}

export function sameOrigin(request: NextRequest) {
  if (
    request.headers.get("origin") !== request.nextUrl.origin ||
    request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json"
  )
    fail("Same-origin JSON requests are required.", 403);
  if (Number(request.headers.get("content-length") || 0) > 4096)
    fail("Request too large.", 413);
}
export async function body(request: NextRequest) {
  const text = await request.text();
  if (text.length > 4096) fail("Request too large.", 413);
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== "object" || Array.isArray(data))
      fail("Invalid request.");
    return data as Record<string, unknown>;
  } catch {
    fail("Invalid JSON request.");
  }
}
export async function attempt(
  admin: ModerationActor,
  action: string,
) {
  const { data, error } = await db.rpc("moderation_rate_limit", {
    p_admin: admin.id,
    p_session: admin.security_session_id,
    p_action: action,
  });
  if (error) fail("Security rate limiting unavailable.", 503);
  if (!data)
    fail(
      "Too many verification attempts or session expired. Wait ten minutes and sign in again.",
      429,
    );
}
export async function audit(
  admin: ModerationActor,
  action: string,
  outcome: string,
) {
  const { error } = await db
    .from("moderation_security_events")
    .insert({
      admin_id: admin.id,
      session_id: admin.security_session_id,
      action,
      outcome,
    });
  if (error) fail("Security audit could not be recorded.", 503);
}
export async function verifyTotp(
  admin: ModerationActor,
  action: string,
  generation: number | null,
  code: unknown,
) {
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) {
    await audit(admin, action, "totp_invalid_format");
    fail("Enter the six-digit Authenticator code.");
  }
  const pepper = process.env.ADMIN_2FA_PEPPER;
  if (!pepper || pepper.length < 32)
    fail("Server security pepper is not configured.", 503);
  const client = await createClient();
  const { data: user, error: userError } = await client.auth.getUser();
  if (userError || !user.user || user.user.id !== admin.supabase_user_id)
    fail(
      "Authenticator identity does not match this admin session. Sign in again.",
      403,
    );
  const { data: security, error } = await db
    .from("admin_users")
    .select("two_factor_totp_enabled,two_factor_totp_factor_id")
    .eq("id", admin.id)
    .single();
  if (error) fail("Authenticator settings are unavailable.", 503);
  if (
    !security?.two_factor_totp_enabled ||
    !security.two_factor_totp_factor_id
  )
    fail("Set up Google Authenticator in the Security Centre first.", 403);
  const factorId = security.two_factor_totp_factor_id;
  const { data: factors, error: factorError } =
    await client.auth.mfa.listFactors();
  if (
    factorError ||
    !factors.totp.some((f) => f.id === factorId && f.status === "verified")
  )
    fail("A verified Authenticator factor is required.", 403);
  const proof = randomBytes(32).toString("hex");
  const codeHash = createHmac("sha256", pepper)
    .update(`${factorId}:${code}`)
    .digest("hex");
  const cleanup = await db
    .from("moderation_proofs")
    .delete()
    .lt("expires_at", new Date(Date.now() - 180000).toISOString());
  if (cleanup.error) fail("Verification storage unavailable.", 503);
  // Reserve atomically before calling Auth. Concurrent submissions cannot reuse this code.
  const reserved = await db
    .from("moderation_proofs")
    .insert({
      proof_hash: hash(proof),
      code_hash: codeHash,
      admin_id: admin.id,
      session_id: admin.security_session_id,
      action,
      generation,
      device_id: admin.trusted_device_id,
      consumed_at: new Date().toISOString(),
    });
  if (reserved.error) {
    if (reserved.error.code !== "23505") fail("Verification storage is unavailable.", 503);
    await audit(admin, action, "totp_reused");
    fail("Wait for a new Authenticator code before trying again.", 409);
  }
  const verified = await client.auth.mfa.challengeAndVerify({ factorId, code });
  if (verified.error) {
    await audit(admin, action, "totp_rejected");
    fail("Authenticator code is invalid, expired or already used.", 403);
  }
  const updated = await db
    .from("moderation_proofs")
    .update({ consumed_at: null })
    .eq("proof_hash", hash(proof))
    .gt("expires_at", new Date().toISOString())
    .select("expires_at").maybeSingle();
  if (updated.error) fail("Verification could not be saved.", 503);
  if (!updated.data) {
    await audit(admin, action, "proof_expired");
    fail("Verification expired. Enter a new Authenticator code.", 403, "proof_rejected");
  }
  await audit(admin, action, "totp_verified");
  return { proof, expiresAt: updated.data.expires_at as string };
}
