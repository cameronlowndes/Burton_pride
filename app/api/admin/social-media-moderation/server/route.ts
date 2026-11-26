import { canModerationOperation, requireModerationOperation } from "@/lib/moderation/access";
import { NextRequest } from "next/server";
import {
  attempt,
  audit,
  body,
  db,
  errorResponse,
  fail,
  claimControlProof,
  controlPasswordStatus,
  isControlPassword,
  json,
  requireServiceRevision,
  sameOrigin,
  verifyControlPassword,
} from "@/lib/moderation/server";
import { adminDisplayName } from "@/lib/moderation/navigation";
import { effectiveStatus } from "@/supabase/functions/_shared/moderation";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
async function recentSecurityEvents() {
  const { data, error } = await db.from("moderation_security_events")
    .select("id,action,outcome,created_at,actor:admin_users(full_name)")
    .order("id", { ascending: false }).limit(20);
  if (error) return { available: false as const };
  return {
    available: true as const,
    events: (data ?? []).map(({ id, action, outcome, created_at, actor }) => ({
      id, action, outcome, created_at,
      actor: actor ? adminDisplayName(Array.isArray(actor) ? actor[0] : actor) : null,
    })),
  };
}

export async function GET() {
  try {
    const admin = await requireModerationOperation("view");
    const canControl = canModerationOperation(admin, "serviceControl");
    const [
      service,
      connections,
      jobs,
      decisions,
      history,
      failedCount,
      queuedCount,
      reviewCount,
      firstStarted,
      recentRecovery,
      passwordStatus,
      securityEvents,
    ] = await Promise.all([
      db
        .from("moderation_service")
        .select(
          "enabled,status,generation,started_at,last_restart_at,last_manual_restart_at,next_restart_at,last_refresh_at,heartbeat_at,next_health_check_at,last_processed_at,recovery_attempts,error,lease_until",
        )
        .eq("id", true)
        .single(),
      db.from("moderation_connections").select("*"),
      db
        .from("moderation_jobs")
        .select("id,platform,status,attempts,last_error,received_at")
        .order("received_at", { ascending: false })
        .limit(10),
      db
        .from("moderation_decisions")
        .select("*,moderation_jobs(content)")
        .eq("action_status", "review")
        .order("created_at", { ascending: false })
        .limit(20),
      db
        .from("moderation_history")
        .select("*")
        .order("created_at", { ascending: false })
        .limit(10),
      db
        .from("moderation_jobs")
        .select("id", { head: true, count: "exact" })
        .eq("status", "failed"),
      db
        .from("moderation_jobs")
        .select("id", { head: true, count: "exact" })
        .in("status", ["queued", "processing"]),
      db
        .from("moderation_decisions")
        .select("job_id", { head: true, count: "exact" })
        .eq("action_status", "review"),
      db
        .from("moderation_history")
        .select("created_at")
        .eq("outcome", "completed")
        .order("created_at", { ascending: true })
        .limit(1)
        .maybeSingle(),
      db
        .from("moderation_history")
        .select("id", { head: true, count: "exact" })
        .eq("kind", "recovery")
        .gte("created_at", new Date(Date.now() - 86400000).toISOString()),
      canControl ? controlPasswordStatus() : Promise.resolve(null),
      canModerationOperation(admin, "viewAudit") ? recentSecurityEvents() : Promise.resolve(null),
    ]);
    if (
      [
        service,
        connections,
        jobs,
        decisions,
        history,
        failedCount,
        queuedCount,
        reviewCount,
        firstStarted,
        recentRecovery,
      ].some((r) => r.error)
    )
      fail(
        "Dashboard data could not be read from Supabase. Check migrations and database availability.",
        503,
      );
    const s = service.data;
    if (!s) fail("Service state is missing.", 503);
    const now = Date.now();
    const status = effectiveStatus(s, now);
    const degraded =
      !!failedCount.count || !!recentRecovery.count || s.recovery_attempts > 0;
    const base = Date.parse(
      s.last_refresh_at ||
        firstStarted.data?.created_at ||
        new Date(now).toISOString(),
    );
    return json({
      ok: true,
      serverTime: new Date(now).toISOString(),
      service: {
        ...s,
        status,
        error:
          status === "Error" && s.status === "Running"
            ? "Worker heartbeat is overdue. Inspect the scheduler and worker logs."
            : s.error,
      },
      connections: connections.data,
      canControl,
      controlPasswordConfigured: passwordStatus?.configured === true,
      controlPasswordRequiresRotation: passwordStatus?.requiresRotation === true,
      canManageControlPassword: canModerationOperation(admin, "manageControlPassword"),
      canReview: canModerationOperation(admin, "reviewComment"),
      jobs: jobs.data,
      decisions: decisions.data,
      history: history.data,
      securityEvents,
      counts: {
        queued: queuedCount.count,
        failed: failedCount.count,
        review: reviewCount.count,
      },
      maintenance: {
        recommendedAt: new Date(
          base + (degraded ? 1 : 7) * 86400000,
        ).toISOString(),
        reason:
          status === "Error"
            ? "Investigate the current error before maintenance."
            : degraded
              ? "Review within 24 hours because failures or recovery attempts were recorded."
              : "Weekly configuration and queue integrity refresh; daily worker restarts remain separate.",
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
export async function POST(request: NextRequest) {
  try {
    sameOrigin(request);
    const admin = await requireModerationOperation("serviceControl");
    const input = await body(request);
    const { action, generation } = input;
    if (
      typeof action !== "string" || !["start", "stop", "restart", "refresh"].includes(action) ||
      typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0
    ) {
      await audit(admin, "command", "invalid_command");
      fail("Invalid command or service revision.");
    }
    await attempt(admin, action);
    await requireServiceRevision(admin, action, generation);
    let claim: string | null = null;
    let passwordVersion: string | null = null;
    if (action !== "start") {
      if (typeof input.proof !== "string" || !/^[a-f0-9]{64}$/.test(input.proof)) {
        await audit(admin, action, "proof_required");
        fail("Complete Authenticator verification first.", 403, "proof_rejected");
      }
      claim = await claimControlProof(admin, action, generation, input.proof);
      if (isControlPassword(input.password)) {
        passwordVersion = await verifyControlPassword(input.password, admin, action);
      }
      if (!passwordVersion) {
        await audit(admin, action, "password_rejected");
        fail("Moderation verification password was rejected. Enter a new Authenticator code.", 403, "password_rejected");
      }
    }
    const { data, error } = await db.rpc("moderation_command", {
      p_admin: admin.id,
      p_session: admin.security_session_id,
      p_auth_user: admin.supabase_user_id,
      p_device: admin.trusted_device_id,
      p_action: action,
      p_generation: generation,
      p_claim: claim,
      p_password_version: passwordVersion,
    });
    if (error || !data) {
      await audit(admin, action, "command_error");
      fail("Could not confirm the command. Refresh the dashboard before retrying.", 503);
    }
    if (!data.accepted) {
      switch (data.reason) {
        case "permission_denied":
          fail("Your moderation permission, device or session changed. Sign in again.", 403);
        case "proof_expired":
          fail("Verification expired. Enter a new Authenticator code.", 403, "proof_rejected");
        case "password_changed":
          fail("The moderation verification password changed. Start verification again.", 403, "password_rejected");
        default:
          fail("Service state changed. Review the updated dashboard before trying again.", 409, "revision_changed");
      }
    }
    return json({ ok: true, generation: data.generation });
  } catch (error) {
    return errorResponse(error);
  }
}
