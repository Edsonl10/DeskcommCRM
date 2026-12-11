import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";

import {
  MFA_ENROLLMENT_COOKIE,
  MFA_ENROLLMENT_TTL_SECONDS,
  recoveryHash,
} from "@/lib/auth/email-mfa-recovery";
import { sendEmail } from "@/lib/email/roteador";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

import { confirmEmailMfaRecovery, requestEmailMfaRecovery } from "./emailMfaRecovery";

vi.mock("next/headers", () => ({ cookies: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/audit", () => ({ audit: vi.fn() }));
vi.mock("@/lib/auth/rate-limit", () => ({ authRateLimited: vi.fn(async () => false) }));
vi.mock("@/lib/branding/saida", () => ({
  marcaDaSaida: vi.fn(async () => ({ nome: "CRM Teste" })),
}));
vi.mock("@/lib/email/roteador", () => ({
  emailConfigurado: vi.fn(async () => true),
  sendEmail: vi.fn(),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn() }));
vi.mock("@/lib/supabase/cookie-secure", () => ({ cookieSecure: vi.fn(() => true) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));

const AGORA = new Date("2026-12-11T10:00:00.000Z");
const USUARIO = "usuario-teste";
const EMAIL = "conta@example.test";
const SESSAO = "sessao-com-senha";
const CODIGO = "A0B1C2D3E4F5";
const SEM_ERRO = { error: null };
const REDIRECT = new Error("redirect");

type Linha = Record<string, string | null>;
type Filtro = (row: Linha) => boolean;

let desafio: Linha | null;

const listarFatores = vi.fn();
const removerFator = vi.fn();
const removerCodigosSalvos = vi.fn();
const gravarCookie = vi.fn<(name: string, value: string, options: unknown) => void>();

const gravarDesafio = vi.fn(async (row: Linha) => {
  desafio = row;
  return SEM_ERRO;
});

const atualizarDesafio = vi.fn((changes: Linha, filters: Filtro[]) => {
  const row = desafio;
  if (!row || !filters.every((filter) => filter(row))) return null;
  Object.assign(row, changes);
  return { user_id: row.user_id };
});

function atualizar(changes: Linha) {
  const filters: Filtro[] = [];
  const query = {
    eq(key: string, value: string) {
      filters.push((row) => row[key] === value);
      return query;
    },
    gt(key: string, value: string) {
      filters.push((row) => (row[key] ?? "") > value);
      return query;
    },
    select: () => query,
    async maybeSingle() {
      return { data: atualizarDesafio(changes, filters), error: null };
    },
    then(resolve: (value: typeof SEM_ERRO) => void) {
      atualizarDesafio(changes, filters);
      resolve(SEM_ERRO);
    },
  };
  return query;
}

function prepararSessao({
  metodo = "password",
  inicio = Math.floor(AGORA.getTime() / 1000) - 60,
  emailConfirmado = true,
  subject = USUARIO,
} = {}) {
  vi.mocked(createClient).mockResolvedValue({
    auth: {
      getUser: async () => ({
        data: {
          user: {
            id: USUARIO,
            email: EMAIL,
            email_confirmed_at: emailConfirmado ? "confirmado" : null,
          },
        },
        error: null,
      }),
      getClaims: async () => ({
        data: {
          claims: {
            sub: subject,
            session_id: SESSAO,
            amr: [{ method: metodo, timestamp: inicio }],
          },
        },
        error: null,
      }),
    },
  } as never);
}

function desafioValido(
  overrides: Partial<Pick<Linha, "user_id" | "session_id" | "code_hash" | "expires_at">> = {},
): Linha {
  return {
    user_id: USUARIO,
    session_id: SESSAO,
    code_hash: recoveryHash(`${EMAIL}:${CODIGO}`),
    expires_at: new Date(AGORA.getTime() + 60_000).toISOString(),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(AGORA);
  desafio = null;
  prepararSessao();
  listarFatores.mockResolvedValue({
    data: {
      factors: [
        { id: "autenticador", factor_type: "totp", status: "verified" },
        { id: "telefone", factor_type: "phone", status: "verified" },
      ],
    },
    error: null,
  });
  removerFator.mockResolvedValue(SEM_ERRO);
  removerCodigosSalvos.mockResolvedValue(SEM_ERRO);
  vi.mocked(sendEmail).mockResolvedValue({ ok: true });
  vi.mocked(cookies).mockResolvedValue({ set: gravarCookie } as never);
  vi.mocked(redirect).mockImplementation(() => {
    throw REDIRECT;
  });
  vi.mocked(createAdminClient).mockReturnValue({
    auth: { admin: { mfa: { listFactors: listarFatores, deleteFactor: removerFator } } },
    from(table: string) {
      if (table === "user_recovery_codes") return { delete: () => ({ eq: removerCodigosSalvos }) };
      if (table !== "user_mfa_email_recovery") throw new Error(`Tabela inesperada: ${table}`);
      return {
        upsert: gravarDesafio,
        update: atualizar,
        select: () => ({
          eq: (_key: string, userId: string) => ({
            maybeSingle: async () => ({
              data: desafio?.user_id === userId ? desafio : null,
              error: null,
            }),
          }),
        }),
      };
    },
  } as never);
});

afterEach(() => vi.useRealTimers());

describe("requestEmailMfaRecovery", () => {
  it.each([
    { caso: "prova antiga", sessao: { inicio: Math.floor(AGORA.getTime() / 1000) - 901 } },
    { caso: "login sem senha", sessao: { metodo: "oauth" } },
    { caso: "e-mail não confirmado", sessao: { emailConfirmado: false } },
    { caso: "identidade divergente", sessao: { subject: "outro-usuario" } },
  ])("não envia código com $caso", async ({ sessao }) => {
    prepararSessao(sessao);
    expect(await requestEmailMfaRecovery()).toEqual({ ok: false, error: "fresh_login_required" });
    expect(gravarDesafio).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("envia ao e-mail confirmado e grava somente o hash, associado à sessão", async () => {
    const resultado = await Reflect.apply(requestEmailMfaRecovery, undefined, [
      "outro@example.test",
    ]);
    expect(resultado).toEqual({ ok: true });
    expect(sendEmail).toHaveBeenCalledTimes(1);
    const mensagem = vi.mocked(sendEmail).mock.calls[0]?.[0];
    expect(mensagem?.to).toBe(EMAIL);
    const enviado = mensagem?.text?.match(/[0-9A-F]{4}(?:-[0-9A-F]{4}){2}/)?.[0];
    expect(enviado).toBeDefined();
    expect(gravarDesafio).toHaveBeenCalledWith(
      {
        user_id: USUARIO,
        session_id: SESSAO,
        code_hash: recoveryHash(`${EMAIL}:${enviado?.replaceAll("-", "")}`),
        expires_at: expect.any(String),
      },
      { onConflict: "user_id" },
    );
  });

  it("invalida o código se o transporte de e-mail recusar o envio", async () => {
    vi.mocked(sendEmail).mockResolvedValueOnce({ ok: false, error: "send_failed" });
    expect(await requestEmailMfaRecovery()).toEqual({ ok: false, error: "unavailable" });
    expect(desafio).toMatchObject({ session_id: null, code_hash: null, expires_at: null });
    expect(removerFator).not.toHaveBeenCalled();
  });
});

describe("confirmEmailMfaRecovery", () => {
  it.each([
    { caso: "código incorreto", entrada: "FFFFFFFFFFFF", overrides: {} },
    { caso: "código vencido", entrada: CODIGO, overrides: { expires_at: AGORA.toISOString() } },
    { caso: "outra sessão", entrada: CODIGO, overrides: { session_id: "outra-sessao" } },
    { caso: "outro usuário", entrada: CODIGO, overrides: { user_id: "outro-usuario" } },
  ])(
    "recusa $caso sem tocar nos fatores nem nos códigos salvos",
    async ({ entrada, overrides }) => {
      desafio = desafioValido(overrides);
      expect(await confirmEmailMfaRecovery(entrada)).toEqual({ ok: false, error: "invalid_code" });
      expect(desafio).not.toHaveProperty("pending_since");
      expect(removerCodigosSalvos).not.toHaveBeenCalled();
      expect(removerFator).not.toHaveBeenCalled();
      expect(gravarCookie).not.toHaveBeenCalled();
    },
  );

  it("consome antes de remover o fator e vincula o cookie ao novo cadastro", async () => {
    desafio = desafioValido();
    await expect(confirmEmailMfaRecovery("a0b1-c2d3-e4f5", "/app/inbox")).rejects.toBe(REDIRECT);
    expect(atualizarDesafio.mock.invocationCallOrder[0]).toBeLessThan(
      removerFator.mock.invocationCallOrder[0]!,
    );
    expect(removerFator.mock.invocationCallOrder[0]).toBeLessThan(
      atualizarDesafio.mock.invocationCallOrder[1]!,
    );
    expect(atualizarDesafio.mock.invocationCallOrder[1]).toBeLessThan(
      gravarCookie.mock.invocationCallOrder[0]!,
    );
    expect(removerCodigosSalvos).toHaveBeenCalledWith("user_id", USUARIO);
    expect(removerFator).toHaveBeenCalledExactlyOnceWith({ userId: USUARIO, id: "autenticador" });
    expect(gravarCookie).toHaveBeenCalledExactlyOnceWith(
      MFA_ENROLLMENT_COOKIE,
      expect.any(String),
      {
        httpOnly: true,
        secure: true,
        sameSite: "strict",
        path: "/",
        maxAge: MFA_ENROLLMENT_TTL_SECONDS,
      },
    );
    const proof = gravarCookie.mock.calls[0]?.[1] ?? "";
    expect(proof).toMatch(/^[0-9a-f]{64}$/);
    expect(desafio).toMatchObject({
      code_hash: null,
      pending_since: AGORA.toISOString(),
      sessions_revoked_at: AGORA.toISOString(),
      enrollment_hash: recoveryHash(proof),
    });
    expect(redirect).toHaveBeenCalledWith("/login?next=%2Fapp%2Finbox");
    expect(await confirmEmailMfaRecovery(CODIGO)).toEqual({ ok: false, error: "invalid_code" });
    expect(removerFator).toHaveBeenCalledTimes(1);
  });

  it("mantém a recuperação pendente e não habilita cadastro se a remoção no provedor falhar", async () => {
    desafio = desafioValido();
    removerFator.mockResolvedValueOnce({ error: { message: "Erro no provedor" } });
    expect(await confirmEmailMfaRecovery(CODIGO)).toEqual({ ok: false, error: "unavailable" });
    expect(desafio).toMatchObject({ code_hash: null, pending_since: AGORA.toISOString() });
    expect(gravarCookie).not.toHaveBeenCalled();
    expect(redirect).not.toHaveBeenCalled();
  });
});
