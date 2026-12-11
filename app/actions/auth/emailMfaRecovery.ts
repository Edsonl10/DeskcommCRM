"use server";

import { randomBytes } from "node:crypto";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";

import { audit } from "@/lib/audit";
import { marcaDaSaida } from "@/lib/branding/saida";
import {
  MFA_EMAIL_CODE_TTL_SECONDS,
  MFA_ENROLLMENT_COOKIE,
  MFA_ENROLLMENT_TTL_SECONDS,
  readMfaRecovery,
  recoveryHash,
} from "@/lib/auth/email-mfa-recovery";
import { authRateLimited } from "@/lib/auth/rate-limit";
import { safeNext } from "@/lib/auth/safe-next";
import { emailConfigurado, sendEmail } from "@/lib/email/roteador";
import { createAdminClient } from "@/lib/supabase/admin";
import { cookieSecure } from "@/lib/supabase/cookie-secure";
import { createClient } from "@/lib/supabase/server";

type EmailRecoveryError = "fresh_login_required" | "rate_limited" | "invalid_code" | "unavailable";
type EmailRecoveryResult = { ok: true } | { ok: false; error: EmailRecoveryError };

const SEND_LIMIT = { ip: 20, id: 3, windowSec: 3600 };
const VERIFY_LIMIT = { ip: 40, id: 8, windowSec: MFA_EMAIL_CODE_TTL_SECONDS };
const PASSWORD_PROOF_SECONDS = 15 * 60;

function expiry(seconds: number): string {
  return new Date(Date.now() + seconds * 1000).toISOString();
}

function emailCodeHash(email: string, code: string): string {
  return recoveryHash(`${email.toLowerCase()}:${code}`);
}

async function freshPasswordSession() {
  const supabase = await createClient();
  const [{ data: identity, error: userError }, { data: token, error: claimsError }] =
    await Promise.all([supabase.auth.getUser(), supabase.auth.getClaims()]);

  const user = identity.user;
  const claims = token?.claims;
  const now = Math.floor(Date.now() / 1000);
  const passwordProved = claims?.amr?.some(
    (entry) =>
      typeof entry !== "string" &&
      entry.method === "password" &&
      entry.timestamp <= now &&
      now - entry.timestamp <= PASSWORD_PROOF_SECONDS,
  );
  if (
    userError ||
    claimsError ||
    !user?.email ||
    !user.email_confirmed_at ||
    !claims?.session_id ||
    claims.sub !== user.id ||
    !passwordProved
  ) {
    return null;
  }

  return { userId: user.id, email: user.email, sessionId: claims.session_id };
}

async function listTotpFactors(userId: string) {
  const { data, error } = await createAdminClient().auth.admin.mfa.listFactors({ userId });
  if (error) throw error;
  return data.factors.filter((factor) => factor.factor_type === "totp");
}

export async function requestEmailMfaRecovery(): Promise<EmailRecoveryResult> {
  try {
    const session = await freshPasswordSession();
    if (!session) return { ok: false, error: "fresh_login_required" };

    if (await authRateLimited("mfa_email_send", session.userId, SEND_LIMIT)) {
      return { ok: false, error: "rate_limited" };
    }

    const [factors, pending] = await Promise.all([
      listTotpFactors(session.userId),
      readMfaRecovery(session.userId),
    ]);
    if (!pending?.pending_since && !factors.some((factor) => factor.status === "verified")) {
      return { ok: false, error: "unavailable" };
    }
    if (!(await emailConfigurado())) return { ok: false, error: "unavailable" };

    const code = randomBytes(6).toString("hex").toUpperCase();
    const codeHash = emailCodeHash(session.email, code);
    const admin = createAdminClient();
    const { error } = await admin.from("user_mfa_email_recovery").upsert(
      {
        user_id: session.userId,
        session_id: session.sessionId,
        code_hash: codeHash,
        expires_at: expiry(MFA_EMAIL_CODE_TTL_SECONDS),
      },
      { onConflict: "user_id" },
    );
    if (error) throw error;

    const brand = await marcaDaSaida(null);
    const formatted = `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}`;
    const result = await sendEmail({
      to: session.email,
      fromName: brand.nome,
      subject: "Código para recuperar o acesso",
      text: `Seu código é ${formatted}. Digite-o na tela de recuperação em até 10 minutos. Se você não solicitou a recuperação, ignore este e-mail.`,
      html: `<p>Seu código é <strong>${formatted}</strong>.</p><p>Digite-o na tela de recuperação em até 10 minutos.</p><p>Se você não solicitou a recuperação, ignore este e-mail.</p>`,
    });
    if (!result.ok) {
      await admin
        .from("user_mfa_email_recovery")
        .update({ session_id: null, code_hash: null, expires_at: null })
        .eq("user_id", session.userId)
        .eq("code_hash", codeHash);
      return { ok: false, error: "unavailable" };
    }

    await audit({ action: "auth.mfa_email_recovery_requested", actorUserId: session.userId });
    return { ok: true };
  } catch {
    return { ok: false, error: "unavailable" };
  }
}

export async function confirmEmailMfaRecovery(
  rawCode: string,
  next?: string,
): Promise<EmailRecoveryResult> {
  let login: URLSearchParams;
  try {
    const session = await freshPasswordSession();
    if (!session) return { ok: false, error: "fresh_login_required" };

    if (await authRateLimited("mfa_email_verify", session.userId, VERIFY_LIMIT)) {
      return { ok: false, error: "rate_limited" };
    }

    const code =
      typeof rawCode === "string" && rawCode.length <= 24
        ? rawCode.replace(/[\s-]/g, "").toUpperCase()
        : "";
    if (!/^[0-9A-F]{12}$/.test(code)) return { ok: false, error: "invalid_code" };

    const admin = createAdminClient();
    const factors = await listTotpFactors(session.userId);
    const proof = randomBytes(32).toString("hex");
    const enrollmentHash = recoveryHash(proof);
    const now = new Date().toISOString();
    // Consome o código e fecha os portões de acesso na mesma operação, antes
    // de remover o autenticador pelo provedor.
    const { data: consumed, error } = await admin
      .from("user_mfa_email_recovery")
      .update({
        session_id: null,
        code_hash: null,
        expires_at: null,
        pending_since: now,
        enrollment_hash: enrollmentHash,
        enrollment_expires_at: expiry(MFA_ENROLLMENT_TTL_SECONDS),
        enrollment_factor_id: null,
      })
      .eq("user_id", session.userId)
      .eq("session_id", session.sessionId)
      .eq("code_hash", emailCodeHash(session.email, code))
      .gt("expires_at", now)
      .select("user_id")
      .maybeSingle();
    if (error) throw error;
    if (!consumed) return { ok: false, error: "invalid_code" };

    const { error: backupError } = await admin
      .from("user_recovery_codes")
      .delete()
      .eq("user_id", session.userId);
    if (backupError) throw backupError;

    for (const factor of factors) {
      const { error: factorError } = await admin.auth.admin.mfa.deleteFactor({
        userId: session.userId,
        id: factor.id,
      });
      if (factorError) throw factorError;
    }

    const { data: cutoff, error: cutoffError } = await admin
      .from("user_mfa_email_recovery")
      .update({ sessions_revoked_at: new Date().toISOString() })
      .eq("user_id", session.userId)
      .eq("enrollment_hash", enrollmentHash)
      .select("user_id")
      .maybeSingle();
    if (cutoffError || !cutoff) return { ok: false, error: "unavailable" };

    (await cookies()).set(MFA_ENROLLMENT_COOKIE, proof, {
      httpOnly: true,
      secure: cookieSecure(),
      sameSite: "strict",
      path: "/",
      maxAge: MFA_ENROLLMENT_TTL_SECONDS,
    });
    await audit({ action: "auth.mfa_email_recovery_verified", actorUserId: session.userId });
    login = new URLSearchParams({ next: safeNext(next, "/app/inbox") });
  } catch {
    return { ok: false, error: "unavailable" };
  }
  redirect(`/login?${login}`);
}
