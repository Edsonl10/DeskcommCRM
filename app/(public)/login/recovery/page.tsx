import Link from "next/link";

import { EmailMfaRecoveryForm } from "@/components/auth/EmailMfaRecoveryForm";
import { RecoveryForm } from "@/components/auth/RecoveryForm";
import { safeNext } from "@/lib/auth/safe-next";
import { createClient } from "@/lib/supabase/server";
import { idiomaDoVisitante } from "@/lib/i18n/idiomaAnonimo";
import { traduzir } from "@/lib/i18n/dicionario";

export const metadata = { title: "Recuperar acesso" };

export default async function RecoveryPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string | string[]; method?: string | string[] }>;
}) {
  const { next: rawNext, method } = await searchParams;
  const next = typeof rawNext === "string" ? safeNext(rawNext, "") || undefined : undefined;
  const byEmail = method === "email";
  const params = new URLSearchParams(next ? { next } : {});
  const loginQuery = params.toString();
  if (!byEmail) params.set("method", "email");
  const recoveryQuery = params.toString();
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  const idioma = await idiomaDoVisitante(
    (user?.user_metadata?.locale as string | undefined) ?? null,
  );
  const t = (texto: string) => traduzir(texto, idioma);

  return (
    <div className="space-y-6">
      <div className="space-y-1.5 text-center">
        <h1 className="text-2xl font-semibold tracking-tight">{t("Recuperar acesso")}</h1>
        <p className="text-sm text-muted-foreground">
          {byEmail
            ? t("Receba um código no e-mail da sua conta para configurar um novo autenticador.")
            : t("Use um código de recuperação para reconfigurar sua autenticação em duas etapas.")}
        </p>
      </div>
      {byEmail ? <EmailMfaRecoveryForm next={next} /> : <RecoveryForm next={next} />}
      <div className="space-y-3 text-center text-sm">
        <Link
          href={recoveryQuery ? `/login/recovery?${recoveryQuery}` : "/login/recovery"}
          className="block text-accent underline-offset-4 hover:underline"
        >
          {byEmail ? t("Usar um código de recuperação salvo") : t("Recuperar por e-mail")}
        </Link>
        <Link
          href={loginQuery ? `/login?${loginQuery}` : "/login"}
          className="text-muted-foreground underline-offset-4 hover:underline"
        >
          {t("Voltar ao login")}
        </Link>
      </div>
    </div>
  );
}
