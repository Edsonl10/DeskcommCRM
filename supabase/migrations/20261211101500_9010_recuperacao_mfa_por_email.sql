-- manifest: Armazena a recuperação de MFA por e-mail no servidor e mantém as operações protegidas bloqueadas durante a troca do autenticador.

create table if not exists public.user_mfa_email_recovery (
  user_id uuid primary key references auth.users(id) on delete cascade,
  session_id uuid,
  code_hash text,
  expires_at timestamptz,
  pending_since timestamptz,
  enrollment_hash text,
  enrollment_expires_at timestamptz,
  enrollment_factor_id uuid,
  sessions_revoked_at timestamptz
);

alter table public.user_mfa_email_recovery enable row level security;
revoke all on table public.user_mfa_email_recovery from public, anon, authenticated, service_role;
grant select, insert, update, delete on table public.user_mfa_email_recovery to service_role;

-- O estado pertence à conta do JWT. Mesmo depois de concluída a recuperação,
-- tokens revogados ou emitidos antes da troca não voltam a valer.
create or replace function public.fn_mfa_email_recovery_blocked()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
    from public.user_mfa_email_recovery r
    where r.user_id = auth.uid()
      and (
        r.pending_since is not null
        or (
          r.sessions_revoked_at is not null
          and not exists (
            select 1
            from auth.sessions s
            where s.id = nullif(auth.jwt()->>'session_id', '')::uuid
              and s.user_id = r.user_id
              and (s.not_after is null or s.not_after > now())
              -- GoTrue arredonda iat a segundos. A sessão precisa existir
              -- depois da revogação, inclusive no mesmo segundo da troca.
              and (auth.jwt()->>'iat')::numeric >= floor(extract(epoch from r.sessions_revoked_at))
          )
        )
      )
  );
$$;
revoke all on function public.fn_mfa_email_recovery_blocked() from public, anon, authenticated, service_role;
grant execute on function public.fn_mfa_email_recovery_blocked() to authenticated;

create or replace function public.fn_session_mfa_proven()
returns boolean language sql stable security definer set search_path = '' as $$
  select case
    when auth.uid() is null then false
    when public.fn_mfa_email_recovery_blocked() then false
    when coalesce(auth.jwt()->>'aal', 'aal1') = 'aal2' then true
    else not exists (
      select 1
      from auth.mfa_factors
      where user_id = auth.uid() and factor_type = 'totp' and status = 'verified'
    )
  end;
$$;
revoke all on function public.fn_session_mfa_proven() from public, anon, authenticated;

-- As funções de autoridade também são usadas por RPCs SECURITY DEFINER,
-- onde a política da tabela não é executada.
create or replace function public.fn_is_platform_admin()
returns boolean language sql stable security definer set search_path = '' as $$
  select not public.fn_mfa_email_recovery_blocked() and exists (
    select 1 from public.platform_admins
    where user_id = auth.uid() and revoked_at is null
  );
$$;

create or replace function public.fn_is_platform_admin_full()
returns boolean language sql stable security definer set search_path = '' as $$
  select not public.fn_mfa_email_recovery_blocked() and exists (
    select 1 from public.platform_admins
    where user_id = auth.uid() and revoked_at is null and scope = 'full'
  );
$$;

create or replace function public.fn_user_org_ids()
returns setof uuid language sql stable security definer set search_path = '' as $$
  select permitted.organization_id
  from (
    select organization_id
    from public.user_organizations
    where user_id = auth.uid() and revoked_at is null
    union
    select (support->>'organization_id')::uuid
    from (select public.fn_support_context() as support) as context
    where support->>'status' = 'active'
  ) as permitted
  where not public.fn_mfa_email_recovery_blocked();
$$;

create or replace function public.fn_user_role_in_org(p_org uuid)
returns text language sql stable security definer set search_path = '' as $$
  select case
    when public.fn_mfa_email_recovery_blocked() then null
    when support->>'status' = 'active' and (support->>'organization_id')::uuid = p_org then
      case when support->>'access_mode' = 'full' then 'admin' else 'viewer' end
    else (
      select role
      from public.user_organizations
      where user_id = auth.uid() and organization_id = p_org and revoked_at is null
      limit 1
    )
  end
  from (select public.fn_support_context() as support) as context;
$$;

-- A política de SELECT de conversations continua calculando um só contexto
-- por consulta; INSERT, UPDATE e DELETE já passam pelos papéis acima.
create or replace function public.fn_contexto_de_leitura_inbox()
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'pessoa', actor.id,
    'plataforma', actor.id is not null and public.fn_is_platform_admin(),
    'vinculos', coalesce((
      select jsonb_object_agg(m.organization_id::text,
        jsonb_build_object('papel', m.role, 'permissoes', m.inbox_permissions))
      from public.user_organizations m
      where m.user_id = actor.id and m.revoked_at is null
    ), '{}'::jsonb)
  )
  from (
    select case when not public.fn_mfa_email_recovery_blocked() then auth.uid() end as id
  ) as actor;
$$;

revoke execute on function public.fn_is_platform_admin(), public.fn_is_platform_admin_full(),
  public.fn_user_org_ids(), public.fn_user_role_in_org(uuid), public.fn_contexto_de_leitura_inbox()
  from public, anon;
grant execute on function public.fn_is_platform_admin(), public.fn_is_platform_admin_full(),
  public.fn_user_org_ids(), public.fn_user_role_in_org(uuid), public.fn_contexto_de_leitura_inbox()
  to authenticated, service_role;

-- As rotas de Inbox e CRM também consultam tabelas diretamente com o JWT
-- da sessão. A política restritiva soma-se às regras de papel e visibilidade.
do $$
declare
  relation text;
begin
  foreach relation in array array['contacts', 'conversation_notes', 'crm_leads', 'messages']
  loop
    execute format('drop policy if exists mfa_email_recovery_gate on public.%I', relation);
    execute format(
      'create policy mfa_email_recovery_gate on public.%I as restrictive for all to authenticated
       using ((select not public.fn_mfa_email_recovery_blocked()))
       with check ((select not public.fn_mfa_email_recovery_blocked()))',
      relation
    );
  end loop;
end;
$$;
