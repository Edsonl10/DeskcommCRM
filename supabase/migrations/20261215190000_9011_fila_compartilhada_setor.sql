-- manifest: Exibe a espera humana aos atendentes do setor até o primeiro aceite e impede nova distribuição automática da fila compartilhada.
-- A reserva manual vale por episódio. A visibilidade é derivada mesmo se o
-- worker estiver parado ou se o setor for manual, sem backfill de conversas.
alter table public.conversations add column if not exists shared_waiting boolean not null default false;

-- Filtro calculado do PostgREST e da leitura via RLS. Não amplia a aba de
-- trabalho de um agente com acesso de consulta a Todos para outros setores.
create or replace function public.inbox_shared(public.conversations) returns boolean
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if $1.assigned_to_user_id is not null or $1.assigned_department_id is null
     or $1.status in ('closed','archived','resolved') or coalesce($1.is_group,false)
     or auth.uid() is null then return false; end if;
  return exists (
    select 1 from public.departments d
    join public.user_organizations u on u.organization_id=d.organization_id
      and u.user_id=auth.uid() and u.revoked_at is null
    where d.organization_id=$1.organization_id and d.id=$1.assigned_department_id and d.is_active
      and (u.role in ('manager','admin') or (u.role='agent' and exists (
        select 1 from public.department_members dm where dm.organization_id=d.organization_id
          and dm.department_id=d.id and dm.user_id=u.user_id)))
  ) and exists (
    select 1 from public.contacts ct where ct.organization_id=$1.organization_id
      and ct.id=$1.contact_id and not coalesce(ct.is_personal,false)
  ) and public.inbox_state($1)='unassigned';
end $$;
revoke all on function public.inbox_shared(public.conversations) from public, anon;
grant execute on function public.inbox_shared(public.conversations) to authenticated, service_role;

-- A leitura ganha somente a fila. Não conceder, por consequência, escrita
-- direta sobre mensagens e conversas antes de assumir.
create or replace function public.fn_leitura_inbox_no_contexto(public.conversations, jsonb)
returns boolean language plpgsql stable set search_path = public, pg_temp as $$
declare
  vinculo jsonb;
begin
  if coalesce(($2->>'plataforma')::boolean, false) then return true; end if;
  vinculo := $2->'vinculos'->($1.organization_id::text);
  if vinculo is null then return false; end if;
  if vinculo->>'papel' in ('manager', 'admin')
     or $1.assigned_to_user_id = ($2->>'pessoa')::uuid then
    return true;
  end if;
  -- inbox_state encerra nestes mesmos três estados antes de consultar IA.
  if $1.status in ('closed', 'archived', 'resolved') then
    return coalesce(vinculo->'permissoes'->'closed' = 'true'::jsonb, false);
  end if;
  if vinculo->>'papel' = 'agent' and $1.assigned_to_user_id is null
     and $1.assigned_department_id is not null and public.inbox_shared($1) then
    return true;
  end if;
  -- Todos inclui todas as conversas não encerradas, inclusive as da IA.
  if vinculo->'permissoes'->'all' = 'true'::jsonb then return true; end if;
  if vinculo->'permissoes'->'ai' = 'true'::jsonb then
    return public.inbox_state($1) = 'ai';
  end if;
  return false;
end $$;
revoke execute on function public.fn_leitura_inbox_no_contexto(public.conversations, jsonb) from public, anon;
grant execute on function public.fn_leitura_inbox_no_contexto(public.conversations, jsonb) to authenticated, service_role;

create or replace function public.fn_can_write_inbox(p_org uuid, p_conversation uuid)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select public.fn_is_platform_admin_full() or exists (
    select 1 from public.conversations c join public.user_organizations m on m.organization_id = c.organization_id
    where c.organization_id = p_org and c.id = p_conversation and m.user_id = auth.uid()
      and m.revoked_at is null and m.role in ('agent','manager','admin')
      and public.fn_can_read_inbox(c)
      and (m.role in ('manager','admin') or c.assigned_to_user_id = auth.uid()
        or (c.assigned_to_user_id is null and (c.assigned_department_id is null
          or c.is_group or public.inbox_state(c)<>'unassigned')))
  );
$$;
revoke all on function public.fn_can_write_inbox(uuid,uuid) from public, anon;
grant execute on function public.fn_can_write_inbox(uuid,uuid) to authenticated, service_role;

-- A mudança de dono é serializada pela RPC original (FOR NO KEY UPDATE +
-- expected_assignee). Conferir o setor ainda sob o mesmo bloqueio, inclusive
-- se o agente abrir um link antigo ou a conversa mudar de setor em outra aba.
create or replace function public.fn_guard_shared_waiting() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if tg_op='UPDATE' then
    if old.assigned_to_user_id is null and new.assigned_to_user_id is not null
       and old.assigned_department_id is not null and auth.uid() is not null
       and old.status not in ('closed','archived','resolved') and not coalesce(old.is_group,false)
       and not public.fn_role_at_least(old.organization_id,'manager')
       and public.inbox_state(old)='unassigned' and not public.inbox_shared(old) then
      raise exception 'department_membership_required' using errcode='42501';
    end if;
    if new.assigned_department_id is distinct from old.assigned_department_id
       or new.service_revision is distinct from old.service_revision then
      new.shared_waiting := false;
    end if;
  end if;
  if new.assigned_to_user_id is not null or new.assigned_department_id is null
     or new.status in ('closed','archived','resolved','ai_handling') then
    new.shared_waiting := false;
  end if;
  if current_user='authenticated' and
    (case when tg_op='INSERT' then new.shared_waiting else new.shared_waiting is distinct from old.shared_waiting end)
    then raise exception 'queue_managed_by_routing' using errcode='42501'; end if;
  return new;
end $$;
revoke all on function public.fn_guard_shared_waiting() from public, anon, authenticated;
drop trigger if exists trg_guard_shared_waiting on public.conversations;
create trigger trg_guard_shared_waiting before insert or update of assigned_to_user_id,
  assigned_department_id, status, service_revision, shared_waiting on public.conversations
  for each row execute function public.fn_guard_shared_waiting();

-- Manter o bloqueio e a ordem da 9005. Decidir entre reserva individual e
-- fila compartilhada na mesma transação, inclusive com eventos repetidos.
create or replace function public.fn_department_routing_claim(
 p_org uuid,p_conversation uuid,p_channel uuid,p_department uuid,p_candidates jsonb,p_department_snapshot jsonb
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare c public.conversations; d public.departments; a public.attendant_availability;
 contact uuid; chosen uuid; previous_user uuid; current_load integer; candidate_schedule jsonb;
begin
 if not public.fn_support_write_allowed(p_org) then raise exception 'support_readonly' using errcode='42501';end if;
 if jsonb_typeof(p_candidates) is distinct from 'array' then raise exception 'routing_candidates_invalid' using errcode='22023';end if;
 select contact_id into contact from public.conversations where organization_id=p_org and id=p_conversation;
 if not found then return jsonb_build_object('result','conversation_changed');end if;
 perform public.fn_service_lock(p_org,contact);
 perform pg_advisory_xact_lock(hashtextextended(p_org::text||':'||p_department::text,9005));
 select * into d from public.departments where organization_id=p_org and id=p_department and is_active for share;
 if not found or jsonb_build_object('distribution_method',d.distribution_method,'only_online',d.only_online,
   'contact_stickiness',d.contact_stickiness,'schedule',d.schedule) is distinct from p_department_snapshot
   then return jsonb_build_object('result','department_changed');end if;
 if d.distribution_method='manual' then return jsonb_build_object('result','department_changed');end if;
 perform 1 from public.channel_sessions where organization_id=p_org and id=p_channel for share;
 if not found then return jsonb_build_object('result','conversation_changed');end if;
 select * into c from public.conversations where organization_id=p_org and id=p_conversation for no key update;
 if not found or c.contact_id is distinct from contact or c.channel_session_id is distinct from p_channel
   or c.assigned_department_id is distinct from p_department or c.status not in('open','pending','claimed','ai_handling') or c.is_group
   then return jsonb_build_object('result','conversation_changed');end if;
 if c.assigned_to_user_id is not null then return jsonb_build_object('result','already_assigned');end if;
 if exists(select 1 from public.contacts where organization_id=p_org and id=contact and is_personal)
   then return jsonb_build_object('result','conversation_changed');end if;
 if c.shared_waiting and public.inbox_state(c)='unassigned' then
   return jsonb_build_object('result','shared_waiting');
 end if;
 if d.contact_stickiness then
   select e.to_user_id into previous_user from public.conversation_assignment_events e
    join public.conversations h on h.id=e.conversation_id and h.organization_id=e.organization_id
    where e.organization_id=p_org and h.contact_id=contact and h.assigned_department_id=p_department and e.to_user_id is not null
    order by e.created_at desc,e.id desc limit 1;
 end if;
 select (candidate->>'user_id')::uuid into chosen
  from jsonb_array_elements(p_candidates) candidate
  join public.user_organizations m on m.organization_id=p_org and m.user_id=(candidate->>'user_id')::uuid
    and m.revoked_at is null and m.role in('agent','manager','admin')
  join public.department_members dm on dm.organization_id=p_org and dm.department_id=p_department
    and dm.user_id=m.user_id and dm.receives_auto_distribution
  left join public.attendant_availability av on av.organization_id=p_org and av.user_id=m.user_id
  cross join lateral (select count(*) n from public.conversations x where x.organization_id=p_org
    and x.assigned_to_user_id=m.user_id and x.status in('open','pending','claimed','ai_handling')) load
  left join lateral (select max(e.created_at) last_at from public.conversation_assignment_events e
    join public.conversations h on h.id=e.conversation_id and h.organization_id=e.organization_id
    where e.organization_id=p_org and e.to_user_id=m.user_id and h.assigned_department_id=p_department) history on true
  where (not d.only_online or (av.is_available and av.last_heartbeat_at >= now() - interval '180 seconds'))
    and (coalesce(av.capacity,5)=0 or load.n<coalesce(av.capacity,5))
    and coalesce(av.schedule,'{}'::jsonb)=coalesce(candidate->'schedule','{}'::jsonb)
  order by coalesce(m.user_id=previous_user,false) desc,
    case when d.distribution_method='least_loaded' then load.n else 0 end,
    history.last_at asc nulls first,m.user_id limit 1;
 -- Mesmo quando o setor admite distribuição offline, não reservar para
 -- uma pessoa ausente se a equipe inteira estiver sem atendimento.
 if chosen is null or (not d.only_online and not exists (
   select 1 from jsonb_array_elements(p_candidates) a1
   join public.attendant_availability av on av.organization_id=p_org
     and av.user_id=(a1->>'user_id')::uuid
   join public.department_members dm on dm.organization_id=p_org and dm.user_id=av.user_id
     and dm.department_id=p_department and dm.receives_auto_distribution
   join public.user_organizations m on m.organization_id=p_org and m.user_id=av.user_id
     and m.role in ('agent','manager','admin') and m.revoked_at is null
   where av.is_available and av.last_heartbeat_at >= now() - interval '180 seconds'
 )) then
   if public.inbox_state(c)='unassigned' then
     update public.conversations set shared_waiting=true,updated_at=now()
       where organization_id=p_org and id=p_conversation;
     return jsonb_build_object('result','shared_waiting');
   end if;
   return jsonb_build_object('result','no_eligible');
 end if;
 perform pg_advisory_xact_lock(hashtextextended(p_org::text||':'||chosen::text,228));
 perform 1 from public.user_organizations where organization_id=p_org and user_id=chosen
   and revoked_at is null and role in('agent','manager','admin') for share;
 if not found then return jsonb_build_object('result','candidate_revoked');end if;
 perform 1 from public.department_members where organization_id=p_org and department_id=p_department
   and user_id=chosen and receives_auto_distribution for share;
 if not found then return jsonb_build_object('result','candidate_not_allowed');end if;
 select * into a from public.attendant_availability where organization_id=p_org and user_id=chosen for share;
 select candidate->'schedule' into candidate_schedule from jsonb_array_elements(p_candidates) candidate
   where (candidate->>'user_id')::uuid=chosen limit 1;
 if (d.only_online and not coalesce(a.is_available and a.last_heartbeat_at >= now() - interval '180 seconds',false))
   or coalesce(a.schedule,'{}'::jsonb) is distinct from coalesce(candidate_schedule,'{}'::jsonb)
   then return jsonb_build_object('result','capacity_changed');end if;
 select count(*) into current_load from public.conversations where organization_id=p_org and assigned_to_user_id=chosen
   and status in('open','pending','claimed','ai_handling');
 if coalesce(a.capacity,5)>0 and current_load>=coalesce(a.capacity,5) then return jsonb_build_object('result','capacity_changed');end if;
 perform public.fn_conversation_assign(p_org,p_conversation,chosen,'routing',null,true);
 -- Distribuir não é aceitar: o humano recebe na sua fila Aguardando.
 update public.conversations set human_accepted_at=null,bot_silenced_until='infinity'::timestamptz
   where organization_id=p_org and id=p_conversation;
 return jsonb_build_object('result','assigned','user_id',chosen);
end $$;
revoke all on function public.fn_department_routing_claim(uuid,uuid,uuid,uuid,jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.fn_department_routing_claim(uuid,uuid,uuid,uuid,jsonb,jsonb) to service_role;

notify pgrst, 'reload schema';
