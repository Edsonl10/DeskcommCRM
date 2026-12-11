"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { audit, isServiceRoleConfigured } from "@/lib/audit";
import {
  mayEnrollAfterRecovery,
  readMfaRecovery,
} from "@/lib/auth/email-mfa-recovery";
import { generateRecoveryCodes, hashRecoveryCode } from "@/lib/auth/recovery-codes";

export type ConfirmMfaEnrollResult =
  | { ok: true; recovery_codes: string[] }
  | { ok: false; error: "invalid_code" | "challenge_failed" | "verify_failed"; message?: string };

/**
 * Confirms a TOTP enrollment by issuing a challenge + verifying the code, then
 * generates 10 single-use recovery codes (sha256-hashed, stored as bytea).
 *
 * Recovery codes are returned ONCE to the caller for display — never stored
 * plaintext. Caller is responsible for showing them to the user with copy /
 * download / acknowledge UX.
 */
export async function confirmMfaEnroll(
  code: string,
  factorId: string,
): Promise<ConfirmMfaEnrollResult> {
  const supabase = await createClient();
  const hdrs = await headers();
  const requestId = hdrs.get("x-request-id");
  const ip = hdrs.get("x-forwarded-for")?.split(",")[0]?.trim() ?? null;
  const userAgent = hdrs.get("user-agent") ?? null;

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  if (!/^\d{6}$/.test(code)) {
    return { ok: false, error: "invalid_code" };
  }

  const state = await readMfaRecovery(user.id);
  const recovery = state?.pending_since ? state : null;
  if (recovery && (
    recovery.enrollment_factor_id !== factorId || !(await mayEnrollAfterRecovery(recovery))
  )) {
    return { ok: false, error: "verify_failed" };
  }

  const { data: challenge, error: challengeErr } = await supabase.auth.mfa.challenge({
    factorId,
  });
  if (challengeErr || !challenge) {
    return { ok: false, error: "challenge_failed", message: challengeErr?.message };
  }

  const { error: verifyErr } = await supabase.auth.mfa.verify({
    factorId,
    challengeId: challenge.id,
    code,
  });
  if (verifyErr) {
    return { ok: false, error: "verify_failed", message: verifyErr.message };
  }

  if (recovery) {
    const { data: completed, error: completeError } = await createAdminClient()
      .from("user_mfa_email_recovery")
      .update({
        pending_since: null,
        enrollment_hash: null,
        enrollment_expires_at: null,
        enrollment_factor_id: null,
        session_id: null,
        code_hash: null,
        expires_at: null,
      })
      .eq("user_id", user.id)
      .eq("enrollment_hash", recovery.enrollment_hash)
      .eq("enrollment_factor_id", factorId)
      .gt("enrollment_expires_at", new Date().toISOString())
      .select("user_id")
      .maybeSingle();
    if (completeError || !completed) return { ok: false, error: "verify_failed" };
  }

  // Generate + hash 10 recovery codes.
  const codes = generateRecoveryCodes();
  const rows = codes.map((c) => ({
    user_id: user.id,
    code_hash: hashRecoveryCode(c),
  }));

  // Try user-scoped first (RLS policy `recovery_codes_self` permits insert
  // where user_id = auth.uid()). Fall back to admin if RLS rejects (e.g. AAL
  // policy mismatch).
  let { error: insertErr } = await supabase.from("user_recovery_codes").insert(rows);
  if (insertErr && isServiceRoleConfigured()) {
    const admin = createAdminClient();
    const r = await admin.from("user_recovery_codes").insert(rows);
    insertErr = r.error;
  }
  if (insertErr) {
    console.error("[confirmMfaEnroll] failed to insert recovery codes:", insertErr.message);
  }

  await audit({
    action: "auth.mfa_enrolled",
    actorUserId: user.id,
    metadata: { recovery_codes_generated: codes.length, recovered_by_email: Boolean(recovery) },
    requestId,
    ip,
    userAgent,
  });

  return { ok: true, recovery_codes: codes };
}
