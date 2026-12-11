import { describe, expect, it } from "vitest";
import { sql } from "./gov-helpers";

const conta = "90100000-0000-4000-8000-000000000001";
const fatorAnterior = "90100000-0000-4000-8000-000000000002";
const fatorNovo = "90100000-0000-4000-8000-000000000003";
const sessaoAnterior = "90100000-0000-4000-8000-000000000004";
const sessaoNova = "90100000-0000-4000-8000-000000000005";
const empresa = "90100000-0000-4000-8000-000000000006";
const contato = "90100000-0000-4000-8000-000000000007";
const canal = "90100000-0000-4000-8000-000000000008";
const conversa = "90100000-0000-4000-8000-000000000009";
const corte = 1_800_000_000;

function afirmaSessao(nivel: "aal1" | "aal2", sessao = sessaoAnterior, emitidaEm = corte - 1) {
  const claims = JSON.stringify({ sub: conta, aal: nivel, session_id: sessao, iat: emitidaEm });
  return `set local request.jwt.claims = '${claims}';`;
}

function provaDaSessao(nivel: "aal1" | "aal2", sessao?: string, emitidaEm?: number) {
  return `
    ${afirmaSessao(nivel, sessao, emitidaEm)}
    select public.fn_session_mfa_proven();
  `;
}

function acessoAoCrm(papel: "authenticated" | "service_role") {
  return `
    set local role ${papel};
    select
      (select count(*) from public.contacts where id = '${contato}') as contatos,
      (select count(*) from public.conversations where id = '${conversa}') as conversas;
    reset role;
  `;
}

function autoridade() {
  return `
    set local role authenticated;
    select
      (select count(*) from public.fn_user_org_ids() as orgs where orgs = '${empresa}'),
      coalesce(public.fn_user_role_in_org('${empresa}'), 'sem-papel'),
      public.fn_is_platform_admin(),
      public.fn_is_platform_admin_full(),
      (public.fn_contexto_de_leitura_inbox()->'vinculos') ? '${empresa}';
    reset role;
  `;
}

describe("Recuperação por e-mail da verificação em duas etapas", () => {
  it("restringe o estado da recuperação ao serviço", () => {
    expect(sql(`
      select c.relrowsecurity
      from pg_class c
      where c.oid = 'public.user_mfa_email_recovery'::regclass;
      select
        has_table_privilege('anon', 'public.user_mfa_email_recovery', 'SELECT') as leitor_anonimo,
        has_table_privilege('authenticated', 'public.user_mfa_email_recovery', 'SELECT, INSERT, UPDATE, DELETE') as acesso_autenticado,
        has_table_privilege('service_role', 'public.user_mfa_email_recovery', 'SELECT') as leitura_servico,
        has_table_privilege('service_role', 'public.user_mfa_email_recovery', 'INSERT') as insercao_servico,
        has_table_privilege('service_role', 'public.user_mfa_email_recovery', 'UPDATE') as atualizacao_servico,
        has_table_privilege('service_role', 'public.user_mfa_email_recovery', 'DELETE') as exclusao_servico,
        has_function_privilege('authenticated', 'public.fn_session_mfa_proven()', 'EXECUTE') as prova_de_sessao_direta,
        has_function_privilege('anon', 'public.fn_mfa_email_recovery_blocked()', 'EXECUTE') as consulta_de_bloqueio_anonima,
        has_function_privilege('authenticated', 'public.fn_mfa_email_recovery_blocked()', 'EXECUTE') as consulta_de_bloqueio_autenticada;
      select count(*)
      from pg_policies
      where schemaname = 'public'
        and tablename in ('contacts', 'conversation_notes', 'crm_leads', 'messages')
        and policyname = 'mfa_email_recovery_gate'
        and permissive = 'RESTRICTIVE'
        and cmd = 'ALL'
        and roles = array['authenticated'::name];
    `)).toBe("t\nf|f|t|t|t|t|f|f|t\n4");
  });

  it("bloqueia até confirmar o novo autenticador e não reabre uma sessão revogada", () => {
    expect(sql(`
      \\set QUIET 1
      begin;
      insert into auth.users (id, email) values ('${conta}', 'recuperacao-mfa@invariant.test');
      insert into auth.sessions (id, user_id, aal) values ('${sessaoAnterior}', '${conta}', 'aal2');
      insert into public.organizations (id, slug, legal_name, display_name)
      values ('${empresa}', 'recuperacao-mfa-9010', 'Organização teste', 'Organização teste');
      insert into public.user_organizations (user_id, organization_id, role, accepted_at)
      values ('${conta}', '${empresa}', 'admin', now());
      insert into public.platform_admins (user_id, granted_by, reason)
      values ('${conta}', '${conta}', 'Teste sintético');
      insert into public.contacts (id, organization_id, display_name)
      values ('${contato}', '${empresa}', 'Contato sintético');
      insert into public.channel_sessions (id, organization_id, waha_session_name, webhook_secret_encrypted)
      values ('${canal}', '${empresa}', 'recuperacao-mfa-9010', '\\x00'::bytea);
      insert into public.conversations (id, organization_id, channel_session_id, contact_id, status)
      values ('${conversa}', '${empresa}', '${canal}', '${contato}', 'open');

      select not public.fn_session_mfa_proven();
      ${provaDaSessao("aal1")}
      ${acessoAoCrm("authenticated")}
      ${autoridade()}

      insert into auth.mfa_factors (id, user_id, status, factor_type)
      values ('${fatorAnterior}', '${conta}', 'verified', 'totp');
      ${provaDaSessao("aal1")}
      ${provaDaSessao("aal2")}

      insert into public.user_mfa_email_recovery (user_id, code_hash, expires_at)
      values ('${conta}', 'hash-sintetico', now() + interval '10 minutes');
      ${provaDaSessao("aal2")}
      update public.user_mfa_email_recovery set pending_since = now() where user_id = '${conta}';
      ${provaDaSessao("aal2")}
      ${acessoAoCrm("authenticated")}
      ${autoridade()}
      ${acessoAoCrm("service_role")}

      delete from auth.mfa_factors where id = '${fatorAnterior}';
      delete from auth.sessions where id = '${sessaoAnterior}';
      update public.user_mfa_email_recovery set sessions_revoked_at = to_timestamp(${corte}.5)
      where user_id = '${conta}';

      ${provaDaSessao("aal1")}
      insert into auth.mfa_factors (id, user_id, status, factor_type)
      values ('${fatorNovo}', '${conta}', 'verified', 'totp');
      insert into auth.sessions (id, user_id, aal) values ('${sessaoNova}', '${conta}', 'aal2');
      ${provaDaSessao("aal2", sessaoNova, corte)}

      update public.user_mfa_email_recovery set pending_since = null where user_id = '${conta}';
      ${provaDaSessao("aal2", sessaoAnterior, corte)}
      ${acessoAoCrm("authenticated")}
      ${autoridade()}
      ${provaDaSessao("aal2", sessaoNova, corte - 1)}
      ${provaDaSessao("aal1", sessaoNova, corte)}
      ${provaDaSessao("aal2", sessaoNova, corte)}
      ${acessoAoCrm("authenticated")}
      ${autoridade()}

      rollback;
    `).split("\n")).toEqual([
      "t", // Anônimo é recusado.
      "t", "1|1", "1|admin|t|t|t", // Uma conta sem fator mantém o comportamento normal.
      "f", "t", // A sessão precisa de MFA assim que há fator verificado.
      "t", "f", "0|0", "0|sem-papel|f|f|f", "1|1", // Substituir bloqueia a conta, preservando o serviço.
      "f", "f", // Nem remover o fator antigo nem provar AAL2 isoladamente libera a recuperação.
      "f", "0|0", "0|sem-papel|f|f|f", "f", // A sessão antiga continua inválida.
      "f", "t", "1|1", "1|admin|t|t|t", // A sessão nova ainda precisa comprovar o novo fator.
    ]);
  });
});
