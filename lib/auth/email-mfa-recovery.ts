import { createHash } from "node:crypto";
import { cookies } from "next/headers";

import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

export const MFA_ENROLLMENT_COOKIE = "mfa_recovery_enrollment";
export const MFA_EMAIL_CODE_TTL_SECONDS = 10 * 60;
export const MFA_ENROLLMENT_TTL_SECONDS = 30 * 60;

interface MfaEmailRecovery {
  pending_since: string | null;
  enrollment_hash: string | null;
  enrollment_expires_at: string | null;
  enrollment_factor_id: string | null;
  sessions_revoked_at: string | null;
}

export function recoveryHash(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

export async function readMfaRecovery(userId: string): Promise<MfaEmailRecovery | null> {
  const { data, error } = await createAdminClient()
    .from("user_mfa_email_recovery")
    .select(
      "pending_since, enrollment_hash, enrollment_expires_at, enrollment_factor_id, sessions_revoked_at",
    )
    .eq("user_id", userId)
    .maybeSingle<MfaEmailRecovery>();
  if (error) throw error;
  return data;
}

export async function recoveryEnrollmentHash(): Promise<string | null> {
  const proof = (await cookies()).get(MFA_ENROLLMENT_COOKIE)?.value;
  return proof && /^[0-9a-f]{64}$/.test(proof) ? recoveryHash(proof) : null;
}

export async function mayEnrollAfterRecovery(recovery: MfaEmailRecovery): Promise<boolean> {
  const proof = await recoveryEnrollmentHash();
  return Boolean(
    proof &&
    proof === recovery.enrollment_hash &&
    Date.parse(recovery.enrollment_expires_at ?? "") > Date.now(),
  );
}

export async function mfaRecoveryBlocksSession(recovery: MfaEmailRecovery): Promise<boolean> {
  if (recovery.pending_since) return true;
  if (!recovery.sessions_revoked_at) return false;
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("fn_mfa_email_recovery_blocked");
  if (error) throw error;
  return data !== false;
}
