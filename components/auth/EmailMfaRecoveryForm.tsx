"use client";

import { useState, useTransition } from "react";

import {
  confirmEmailMfaRecovery,
  requestEmailMfaRecovery,
} from "@/app/actions/auth/emailMfaRecovery";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useT } from "@/hooks/i18n/useT";

const EMAIL_CODE = /^[A-F0-9]{12}$/;

export function EmailMfaRecoveryForm({ next }: { next?: string }) {
  const t = useT();
  const mensagens = {
    fresh_login_required: t("Volte ao login e entre com sua senha antes de pedir o código."),
    rate_limited: t("Muitas tentativas. Aguarde alguns minutos e tente novamente."),
    invalid_code: t("Código inválido ou expirado. Confira o código ou solicite outro."),
    unavailable: t(
      "O serviço de recuperação por e-mail está indisponível. Tente novamente mais tarde.",
    ),
  };
  const [code, setCode] = useState("");
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<keyof typeof mensagens | null>(null);
  const [isSending, startSending] = useTransition();
  const [isConfirming, startConfirming] = useTransition();
  const isPending = isSending || isConfirming;

  const sendCode = () => {
    setError(null);
    startSending(async () => {
      const result = await requestEmailMfaRecovery();
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setCode("");
      setSent(true);
    });
  };

  const confirmCode = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!EMAIL_CODE.test(code) || isPending) return;
    setError(null);
    startConfirming(async () => {
      const result = await confirmEmailMfaRecovery(code, next);
      if (result && !result.ok) setError(result.error);
    });
  };

  return (
    <form method="post" onSubmit={confirmCode} className="space-y-4" noValidate>
      {sent && (
        <>
          <p role="status" className="text-sm text-muted-foreground">
            {t("Código enviado. Confira sua caixa de entrada e a pasta de spam.")}
          </p>
          <div className="space-y-1.5">
            <Label htmlFor="email-mfa-code">{t("Código recebido por e-mail")}</Label>
            <Input
              id="email-mfa-code"
              value={code}
              onChange={(event) => setCode(event.target.value.replace(/[\s-]/g, "").toUpperCase())}
              autoComplete="one-time-code"
              autoCapitalize="characters"
              autoFocus
              spellCheck={false}
              disabled={isPending}
              aria-invalid={error === "invalid_code" || undefined}
              aria-describedby="email-mfa-code-hint"
              className="font-mono tracking-widest"
            />
            <p id="email-mfa-code-hint" className="text-xs text-muted-foreground">
              {t(
                "Digite os 12 caracteres do código. Depois, cadastre um novo autenticador para entrar.",
              )}
            </p>
          </div>
        </>
      )}

      {error && (
        <div
          role="alert"
          className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          {mensagens[error]}
        </div>
      )}

      {sent && (
        <Button type="submit" className="w-full" disabled={isPending || !EMAIL_CODE.test(code)}>
          {isConfirming ? t("Confirmando…") : t("Confirmar código")}
        </Button>
      )}
      <Button
        type="button"
        variant={sent ? "outline" : "default"}
        className="w-full"
        onClick={sendCode}
        disabled={isPending}
      >
        {isSending
          ? t("Enviando…")
          : sent
            ? t("Enviar outro código")
            : t("Enviar código por e-mail")}
      </Button>
    </form>
  );
}
