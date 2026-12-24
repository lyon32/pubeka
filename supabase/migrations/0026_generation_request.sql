-- =====================================================================
-- Pubeka — migration 0026 (S21) : la demande de génération, la recherche d'une tentative, la position dans la file
--  1. generation_jobs.request : la demande (réponses, références, format) écrite dans la MÊME transaction que la création.
--     create_generation reçoit p_request (objet obligatoire, 20 000 octets au plus). L'ancienne signature est supprimée.
--     Lisible par les membres de l'espace (droit de lecture existant de la table, accepté).
--  2. find_attempt_by_id / find_attempt_by_request : retrouver une tentative (webhook, reprise). service_role seulement.
--  3. set_queue_position : écrit la position sans changer le statut ; un déclencheur la remet à null dès que le statut quitte
--     `queued` (départ, fin, annulation) ; la bascule la remettait déjà à null (0025).
-- =====================================================================

begin;

alter table public.generation_jobs
  add column request jsonb not null default '{}'::jsonb
    check (jsonb_typeof(request) = 'object' and octet_length(request::text) <= 20000);

-- ---------------------------------------------------------------------
-- 1. create_generation avec la demande (une seule signature)
-- ---------------------------------------------------------------------
drop function public.create_generation(uuid, uuid, uuid, text, text, public.quality_level, int, int, jsonb, uuid, int);
drop function private.create_generation(uuid, uuid, uuid, text, text, public.quality_level, int, int, jsonb, uuid, int);

create or replace function private.create_generation(
  p_workspace uuid, p_created_by uuid, p_idempotency_key uuid,
  p_capability text, p_model_id text, p_level public.quality_level,
  p_count int, p_credits int, p_attempts jsonb, p_request jsonb,
  p_page uuid default null, p_duration_s int default null)
returns table (outcome text, job_id uuid)
language plpgsql security definer set search_path = '' as $$
declare
  v_provider text; v_pstatus text; v_mstatus text; v_caps text[]; v_est numeric; v_budget numeric; v_used numeric; v_id uuid;
  v_month date := (date_trunc('month', now() at time zone 'utc'))::date;
begin
  if p_idempotency_key is null then
    raise exception 'Clé d''idempotence obligatoire' using errcode = '22023';
  end if;
  if p_request is null or jsonb_typeof(p_request) <> 'object' or octet_length(p_request::text) > 20000 then
    raise exception 'Demande invalide : objet de 20 000 octets au plus' using errcode = '22023';
  end if;
  if p_credits is null or p_count is null or p_credits < p_count then
    raise exception 'Crédits invalides : au moins un crédit par visuel' using errcode = '22023';
  end if;
  -- Deux envois de la même clé au même instant : le second attend, puis retrouve la génération du premier.
  perform pg_advisory_xact_lock(hashtextextended('gen-key:' || p_workspace::text || ':' || p_idempotency_key::text, 0));
  select g.id into v_id from public.generation_jobs g where g.workspace_id = p_workspace and g.idempotency_key = p_idempotency_key;
  if found then
    return query select 'existing'::text, v_id;
    return;
  end if;
  if not exists (select 1 from public.workspace_members m
                  where m.workspace_id = p_workspace and m.profile_id = p_created_by and m.role in ('owner', 'editor')) then
    raise exception 'Seul un propriétaire ou un éditeur de l''espace peut lancer une génération' using errcode = '42501';
  end if;
  if p_page is not null and not exists (select 1 from public.pages pg where pg.id = p_page and pg.workspace_id = p_workspace) then
    raise exception 'Page introuvable dans cet espace' using errcode = 'P0002';
  end if;
  select m.provider_code, pr.status, m.status::text, m.capabilities into v_provider, v_pstatus, v_mstatus, v_caps
    from public.media_models m join public.media_providers pr on pr.code = m.provider_code where m.id = p_model_id;
  if v_provider is null then
    raise exception 'Modèle inconnu' using errcode = 'P0002';
  end if;
  if v_mstatus <> 'active' or not (p_capability = any (v_caps)) then
    return query select 'unavailable'::text, null::uuid;   -- modèle désactivé, en test ou sans cette capacité
    return;
  end if;
  v_est := private.estimate_attempts(p_model_id, p_level, p_duration_s, p_count, p_attempts);
  perform pg_advisory_xact_lock(hashtextextended('provider:' || v_provider, 0));   -- 1) fournisseur
  if v_pstatus <> 'active' then
    return query select 'unavailable'::text, null::uuid;
    return;
  end if;
  -- Budget : dépensé + engagé (tentatives non terminées) + cette estimation. UNE seule requête = un seul instantané :
  -- une tentative qui se termine pendant le calcul ne peut pas être oubliée.
  select pr.monthly_budget_usd,
         coalesce((select u.spent_usd from public.provider_usage u where u.provider_code = pr.code and u.month = v_month), 0)
       + coalesce((select sum(r.est_cost_usd) from private.provider_requests r where r.provider_code = pr.code and r.finished_at is null), 0)
    into v_budget, v_used
    from public.media_providers pr where pr.code = v_provider;
  if v_used + v_est > v_budget then
    return query select 'budget'::text, null::uuid;
    return;
  end if;
  v_id := gen_random_uuid();
  begin
    if not private.reserve_credits(p_workspace, p_credits, v_id) then   -- 2) espace
      raise exception 'Solde insuffisant' using errcode = 'PB001';
    end if;
  exception when sqlstate 'PB001' then
    return query select 'insufficient'::text, null::uuid;   -- rien n'est écrit : le sous-bloc est annulé
    return;
  end;
  insert into public.generation_jobs (id, workspace_id, page_id, created_by, capability, model_id, level, duration_s, count,
                                      credits_reserved, status, ledger_key, idempotency_key, request)
  values (v_id, p_workspace, p_page, p_created_by, p_capability, p_model_id, p_level, p_duration_s, p_count,
          p_credits, 'queued', v_id, p_idempotency_key, p_request);
  perform private.insert_attempts(v_id, v_provider, p_model_id, 'origin', p_attempts);
  return query select 'created'::text, v_id;
end $$;

create or replace function public.create_generation(
  p_workspace uuid, p_created_by uuid, p_idempotency_key uuid,
  p_capability text, p_model_id text, p_level public.quality_level,
  p_count int, p_credits int, p_attempts jsonb, p_request jsonb,
  p_page uuid default null, p_duration_s int default null)
returns table (outcome text, job_id uuid) language sql security invoker set search_path = '' as $$
  select * from private.create_generation(p_workspace, p_created_by, p_idempotency_key, p_capability, p_model_id, p_level, p_count, p_credits, p_attempts, p_request, p_page, p_duration_s) $$;

revoke all on function private.create_generation(uuid, uuid, uuid, text, text, public.quality_level, int, int, jsonb, jsonb, uuid, int) from public, anon, authenticated;
grant execute on function private.create_generation(uuid, uuid, uuid, text, text, public.quality_level, int, int, jsonb, jsonb, uuid, int) to service_role;
revoke all on function public.create_generation(uuid, uuid, uuid, text, text, public.quality_level, int, int, jsonb, jsonb, uuid, int) from public, anon, authenticated;
grant execute on function public.create_generation(uuid, uuid, uuid, text, text, public.quality_level, int, int, jsonb, jsonb, uuid, int) to service_role;

-- ---------------------------------------------------------------------
-- 2. Recherche d'une tentative (lecture seule, service_role)
-- ---------------------------------------------------------------------
create or replace function private.find_attempt_by_id(p_attempt uuid)
returns table (attempt_id uuid, job_id uuid, workspace_id uuid, provider_code text, request_id text, state text, model_id text)
language sql stable set search_path = '' as $$
  select r.id, r.generation_job_id, g.workspace_id, r.provider_code, r.request_id, r.state, r.model_id
    from private.provider_requests r join public.generation_jobs g on g.id = r.generation_job_id
   where r.id = p_attempt
$$;

create or replace function private.find_attempt_by_request(p_provider text, p_request_id text)
returns table (attempt_id uuid, job_id uuid, workspace_id uuid, provider_code text, request_id text, state text, model_id text)
language sql stable set search_path = '' as $$
  select r.id, r.generation_job_id, g.workspace_id, r.provider_code, r.request_id, r.state, r.model_id
    from private.provider_requests r join public.generation_jobs g on g.id = r.generation_job_id
   where r.provider_code = p_provider and r.request_id = p_request_id
$$;

create or replace function public.find_attempt_by_id(p_attempt uuid)
returns table (attempt_id uuid, job_id uuid, workspace_id uuid, provider_code text, request_id text, state text, model_id text)
language sql stable security invoker set search_path = '' as $$ select * from private.find_attempt_by_id(p_attempt) $$;
create or replace function public.find_attempt_by_request(p_provider text, p_request_id text)
returns table (attempt_id uuid, job_id uuid, workspace_id uuid, provider_code text, request_id text, state text, model_id text)
language sql stable security invoker set search_path = '' as $$ select * from private.find_attempt_by_request(p_provider, p_request_id) $$;

-- ---------------------------------------------------------------------
-- 3. Position dans la file
-- ---------------------------------------------------------------------
-- true si la position a été écrite (génération en attente seulement). Le statut ne change jamais ici.
create or replace function private.set_queue_position(p_job uuid, p_position int)
returns boolean language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  if p_position is not null and p_position < 0 then
    raise exception 'Position invalide' using errcode = '22023';
  end if;
  update public.generation_jobs set queue_position = p_position where id = p_job and status = 'queued';
  get diagnostics n = row_count;
  return n = 1;
end $$;
create or replace function public.set_queue_position(p_job uuid, p_position int)
returns boolean language sql security invoker set search_path = '' as $$ select private.set_queue_position(p_job, p_position) $$;

-- Dès que le statut quitte `queued` (départ, fin, annulation), la position n'a plus de sens.
create or replace function private.clear_queue_position()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.status is distinct from old.status and new.status <> 'queued' then
    new.queue_position := null;
  end if;
  return new;
end $$;
create trigger generation_jobs_clear_queue_position before update of status on public.generation_jobs
  for each row execute function private.clear_queue_position();

revoke all on function private.find_attempt_by_id(uuid)                   from public, anon, authenticated;
revoke all on function private.find_attempt_by_request(text, text)        from public, anon, authenticated;
revoke all on function private.set_queue_position(uuid, int)              from public, anon, authenticated;
revoke all on function private.clear_queue_position()                     from public, anon, authenticated;
revoke all on function public.find_attempt_by_id(uuid)                    from public, anon, authenticated;
revoke all on function public.find_attempt_by_request(text, text)         from public, anon, authenticated;
revoke all on function public.set_queue_position(uuid, int)               from public, anon, authenticated;
grant execute on function private.find_attempt_by_id(uuid)                to service_role;
grant execute on function private.find_attempt_by_request(text, text)    to service_role;
grant execute on function private.set_queue_position(uuid, int)          to service_role;
grant execute on function public.find_attempt_by_id(uuid)                to service_role;
grant execute on function public.find_attempt_by_request(text, text)     to service_role;
grant execute on function public.set_queue_position(uuid, int)           to service_role;

commit;
