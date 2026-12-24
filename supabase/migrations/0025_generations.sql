-- =====================================================================
-- Pubeka — migration 0025 (S21) : générations de visuels, tentatives d'envoi et crédits atomiques
-- Garanties : une génération n'est jamais facturée deux fois (TR-MED-10) et le registre des crédits reste exact (EC-CRED-01 à 12).
--  - private.provider_requests devient la table des TENTATIVES : la ligne est écrite AVANT l'appel au fournisseur (EC-CRED-05).
--  - Toute transition d'argent est une fonction SQL atomique (schéma private, security definer, search_path vide), avec un
--    enrobage public réservé à service_role (PostgREST n'expose pas private).
--  - Ordre des verrous, toujours le même : ligne du job, puis verrou du fournisseur, puis verrou de l'espace (celui de
--    reserve_credits), puis ligne provider_usage. Aucune impasse possible entre deux fonctions.
--  - Le job reste `queued` et `started_at` vide tant que le fournisseur n'a pas commencé (LLD §6.7, EC-CRED-08).
-- Aucune ancienne migration n'est modifiée.
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- A. Tentatives d'envoi
-- ---------------------------------------------------------------------
do $$ begin
  if exists (select 1 from private.provider_requests) then
    raise exception '0025 : private.provider_requests contient des lignes, la reprise de ces données est une décision à prendre' using errcode = '55000';
  end if;
end $$;

alter table private.provider_requests drop constraint provider_requests_pkey;
alter table private.provider_requests
  alter column request_id drop not null,
  add column id             uuid not null default gen_random_uuid() primary key,
  add column model_id       text not null references public.media_models(id),
  add column slot           int  not null check (slot >= 0),
  add column expected_count int  not null default 1 check (expected_count between 1 and 6),
  add column role           text not null default 'origin' check (role in ('origin','fallback')),
  add column state          text not null default 'prepared'
    check (state in ('prepared','sending','sent','result_received','done','ambiguous','rejected','canceled','superseded')),
  add column outcome        text check (outcome in ('delivered','failed','nsfw')),
  add column est_cost_usd   numeric(12,6) not null default 0 check (est_cost_usd >= 0),
  add column cost_usd       numeric(12,6) check (cost_usd >= 0),
  add column result         jsonb check (result is null or (jsonb_typeof(result) = 'object' and octet_length(result::text) <= 20000)),
  add column collect_attempts int not null default 0 check (collect_attempts >= 0),
  add column sending_at     timestamptz,
  add column sent_at        timestamptz,
  add column result_at      timestamptz,
  add column finished_at    timestamptz,
  add constraint provider_requests_request_id_len check (request_id is null or char_length(request_id) between 1 and 200),
  add constraint provider_requests_done_has_outcome check (state <> 'done' or outcome is not null);

-- Un identifiant de requête fournisseur ne s'attache qu'à UNE tentative (pas de double facturation, TR-MED-10).
create unique index provider_requests_request_uq on private.provider_requests (provider_code, request_id) where request_id is not null;
create index provider_requests_job_idx   on private.provider_requests (generation_job_id);
create index provider_requests_open_idx  on private.provider_requests (state, created_at) where finished_at is null;

-- ---------------------------------------------------------------------
-- B. Colonnes des générations et des visuels
-- ---------------------------------------------------------------------
alter table public.generation_jobs
  add column ledger_key      uuid,
  add column idempotency_key uuid;
update public.generation_jobs set ledger_key = id where ledger_key is null;
alter table public.generation_jobs alter column ledger_key set not null;
alter table public.generation_jobs add constraint generation_jobs_idem_uq unique (workspace_id, idempotency_key);
alter table public.generation_jobs add constraint generation_jobs_error_neutral check (error is null or char_length(error) <= 60);

alter table public.generation_jobs add column fallback_accepted_at timestamptz;   -- le délai d'abandon repart de la bascule

-- Un petit coût (moins d'un centime) ne doit pas disparaître à l'arrondi : 6 décimales, comme model_quality_levels.cost_usd.
alter table public.provider_usage alter column spent_usd type numeric(12,6);

alter table public.visuals add column slot int check (slot is null or slot >= 0);
-- Réservation temporaire du ménage : la suppression du fichier est confirmée APRÈS coup (files_deleted_at).
alter table public.visuals add column files_purge_claimed_at timestamptz;
-- Un résultat rejoué ne crée jamais un second visuel.
alter table public.visuals add constraint visuals_job_slot_uq unique (generation_job_id, slot);

-- ---------------------------------------------------------------------
-- C. Fonctions internes (non appelables par un client)
-- ---------------------------------------------------------------------

-- Vérifie la découpe en tentatives (les créneaux 0..count-1 sont couverts une fois chacun) et CALCULE l'estimation :
-- model_quality_levels.cost_usd x unités (images, ou secondes x durée). L'appelant ne fournit jamais de coût.
create or replace function private.estimate_attempts(p_model text, p_level public.quality_level, p_duration_s int, p_count int, p_attempts jsonb)
returns numeric language plpgsql stable set search_path = '' as $$
declare
  n int; d int; lo int; hi int; v_unit text; v_cost numeric; v_units int;
begin
  if p_attempts is null or jsonb_typeof(p_attempts) <> 'array' or jsonb_array_length(p_attempts) not between 1 and 6 then
    raise exception 'Tentatives invalides' using errcode = '22023';
  end if;
  select count(*), count(distinct s), min(s), max(s) into n, d, lo, hi
    from jsonb_array_elements(p_attempts) a
    cross join lateral generate_series((a ->> 'slot')::int, (a ->> 'slot')::int + coalesce((a ->> 'expected_count')::int, 1) - 1) s;
  if n <> p_count or d <> p_count or lo <> 0 or hi <> p_count - 1 then
    raise exception 'Les tentatives ne couvrent pas exactement les visuels demandés' using errcode = '22023';
  end if;
  select q.unit, q.cost_usd into v_unit, v_cost from public.model_quality_levels q where q.model_id = p_model and q.level = p_level;
  if v_unit is null then
    raise exception 'Niveau de qualité inconnu pour ce modèle' using errcode = 'P0002';
  end if;
  if v_unit = 'second' and (p_duration_s is null or p_duration_s <= 0) then
    raise exception 'Une durée est obligatoire pour ce modèle' using errcode = '22023';
  end if;
  v_units := case when v_unit = 'second' then p_duration_s else 1 end;
  return v_cost * v_units * p_count;
end $$;

create or replace function private.insert_attempts(p_job uuid, p_provider text, p_model text, p_role text, p_attempts jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare j public.generation_jobs%rowtype; v_unit text; v_cost numeric;
begin
  select * into j from public.generation_jobs where id = p_job;
  select q.unit, q.cost_usd into v_unit, v_cost from public.model_quality_levels q where q.model_id = p_model and q.level = j.level;
  insert into private.provider_requests (generation_job_id, provider_code, model_id, slot, expected_count, role, est_cost_usd)
  select p_job, p_provider, p_model, (a ->> 'slot')::int, coalesce((a ->> 'expected_count')::int, 1), p_role,
         v_cost * coalesce((a ->> 'expected_count')::int, 1) * case when v_unit = 'second' then j.duration_s else 1 end
    from jsonb_array_elements(p_attempts) a;
end $$;

-- Coût d'un fournisseur pour le mois en cours (UTC) : une ligne, une seule fois par tentative.
create or replace function private.add_provider_usage(p_provider text, p_cost numeric, p_failed boolean)
returns void language plpgsql security definer set search_path = '' as $$
begin
  insert into public.provider_usage as pu (provider_code, month, spent_usd, requests, failures)
  values (p_provider, (date_trunc('month', now() at time zone 'utc'))::date, p_cost, 1, case when p_failed then 1 else 0 end)
  on conflict (provider_code, month) do update
    set spent_usd = pu.spent_usd + excluded.spent_usd,
        requests  = pu.requests + 1,
        failures  = pu.failures + excluded.failures;
end $$;

-- Règle finale d'une génération dont TOUTES les tentatives sont terminées. Appelante : ligne du job déjà verrouillée.
-- Les compteurs viennent de la base (visuels livrés), jamais de l'appelant. Arrondi : en faveur du client (le crédit en
-- reste, jamais en trop). Tout livré : consommation seule. Rien livré : libération totale. Sinon : libération puis consommation.
create or replace function private.settle_generation(p_job uuid, p_error text)
returns table (job_status text, credits_released int)
language plpgsql security definer set search_path = '' as $$
declare
  j public.generation_jobs%rowtype;
  v_delivered int;
  v_nsfw boolean;
  v_consumed int;
  v_refund int;
  v_status public.job_status;
  v_released int := 0;
begin
  select * into j from public.generation_jobs where id = p_job;
  select count(*)::int into v_delivered from public.visuals where generation_job_id = p_job;
  select exists (select 1 from private.provider_requests where generation_job_id = p_job and outcome = 'nsfw') into v_nsfw;
  v_consumed := (j.credits_reserved::bigint * least(v_delivered, j.count) / j.count)::int;
  v_refund := j.credits_reserved - v_consumed;
  v_status := case
    when v_delivered >= j.count then 'completed'
    when v_delivered = 0 then (case when v_nsfw then 'nsfw' else 'failed' end)
    else 'partial' end;
  update public.generation_jobs g
     set status = v_status, finished_at = now(),
         cost_usd_actual = (select sum(r.cost_usd) from private.provider_requests r where r.generation_job_id = p_job),
         error = case when v_status in ('failed', 'partial') then p_error else null end
   where g.id = p_job;
  if v_refund > 0 then
    v_released := private.release_credits(j.ledger_key, v_refund);
  end if;
  if v_delivered > 0 then
    perform private.consume_credits(j.ledger_key);
  end if;
  return query select v_status::text, v_released;
end $$;

-- ---------------------------------------------------------------------
-- D. Création : budget fournisseur, crédits et tentatives dans UNE transaction
-- ---------------------------------------------------------------------
-- outcome : created | existing | insufficient | budget | unavailable
create or replace function private.create_generation(
  p_workspace uuid, p_created_by uuid, p_idempotency_key uuid,
  p_capability text, p_model_id text, p_level public.quality_level,
  p_count int, p_credits int, p_attempts jsonb,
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
                                      credits_reserved, status, ledger_key, idempotency_key)
  values (v_id, p_workspace, p_page, p_created_by, p_capability, p_model_id, p_level, p_duration_s, p_count,
          p_credits, 'queued', v_id, p_idempotency_key);
  perform private.insert_attempts(v_id, v_provider, p_model_id, 'origin', p_attempts);
  return query select 'created'::text, v_id;
end $$;

-- ---------------------------------------------------------------------
-- E. Cycle d'une tentative
-- ---------------------------------------------------------------------
-- prepared -> sending, une seule fois, jamais sur un job terminé ou annulé. Le job reste `queued` (décision 1).
create or replace function private.claim_attempt(p_attempt uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_job uuid; n int;
begin
  select r.generation_job_id into v_job from private.provider_requests r where r.id = p_attempt;
  if v_job is null then
    raise exception 'Tentative introuvable' using errcode = 'P0002';
  end if;
  perform 1 from public.generation_jobs g where g.id = v_job and g.status in ('queued', 'running') for update;
  if not found then
    return false;
  end if;
  update private.provider_requests set state = 'sending', sending_at = now() where id = p_attempt and state = 'prepared';
  get diagnostics n = row_count;
  return n = 1;
end $$;

-- Rattache l'identifiant du fournisseur. Retourne : sent | attached (état inchangé) | noop (même couple).
-- Un identifiant déjà pris par une autre tentative est refusé par l'index unique (23505, EC-CRED-06).
create or replace function private.mark_attempt_sent(p_attempt uuid, p_request_id text)
returns text language plpgsql security definer set search_path = '' as $$
declare a private.provider_requests%rowtype;
begin
  if p_request_id is null or char_length(p_request_id) not between 1 and 200 then
    raise exception 'Identifiant de requête invalide' using errcode = '22023';
  end if;
  select * into a from private.provider_requests where id = p_attempt for update;
  if not found then
    raise exception 'Tentative introuvable' using errcode = 'P0002';
  end if;
  if a.state = 'prepared' then
    raise exception 'Tentative pas encore envoyée' using errcode = '22023';
  end if;
  if a.request_id is not null then
    if a.request_id = p_request_id then
      return 'noop';
    end if;
    raise exception 'Cette tentative a déjà un autre identifiant de requête' using errcode = '23505';
  end if;
  update private.provider_requests
     set request_id = p_request_id,
         state   = case when state in ('sending', 'ambiguous') then 'sent' else state end,
         sent_at = case when state in ('sending', 'ambiguous') then now() else sent_at end
   where id = p_attempt;
  return case when a.state in ('sending', 'ambiguous') then 'sent' else 'attached' end;
end $$;

-- L'appel a expiré : on ne sait pas si le fournisseur l'a reçu. Jamais renvoyé (EC-META-05).
create or replace function private.mark_attempt_ambiguous(p_attempt uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  update private.provider_requests set state = 'ambiguous' where id = p_attempt and state = 'sending';
  get diagnostics n = row_count;
  return n = 1;
end $$;

-- Refus certain du fournisseur (4xx) : la tentative est terminée, son estimation n'est plus engagée.
create or replace function private.mark_attempt_rejected(p_attempt uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  update private.provider_requests set state = 'rejected', finished_at = now() where id = p_attempt and state = 'sending';
  get diagnostics n = row_count;
  return n = 1;
end $$;

-- Le fournisseur a commencé : le job passe de queued à running (jamais pour une tentative remplacée ou annulée).
create or replace function private.mark_generation_running(p_attempt uuid, p_started_at timestamptz default now())
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_job uuid; v_state text; n int;
begin
  select r.generation_job_id into v_job from private.provider_requests r where r.id = p_attempt;
  if v_job is null then
    raise exception 'Tentative introuvable' using errcode = 'P0002';
  end if;
  perform 1 from public.generation_jobs g where g.id = v_job for update;
  select r.state into v_state from private.provider_requests r where r.id = p_attempt;
  if v_state not in ('sending', 'sent', 'ambiguous', 'result_received') then
    return false;
  end if;
  update public.generation_jobs set status = 'running', started_at = coalesce(started_at, p_started_at)
   where id = v_job and status = 'queued';
  get diagnostics n = row_count;
  return n = 1;
end $$;

-- Un résultat est arrivé. Retourne : stored | noop (déjà reçu) | ignored (tentative remplacée, annulée ou refusée).
create or replace function private.store_attempt_result(p_attempt uuid, p_result jsonb)
returns text language plpgsql security definer set search_path = '' as $$
declare v_job uuid; a private.provider_requests%rowtype;
begin
  select r.generation_job_id into v_job from private.provider_requests r where r.id = p_attempt;
  if v_job is null then
    raise exception 'Tentative introuvable' using errcode = 'P0002';
  end if;
  perform 1 from public.generation_jobs g where g.id = v_job for update;   -- sérialise avec la bascule et l'annulation
  select * into a from private.provider_requests where id = p_attempt for update;
  if a.state in ('superseded', 'canceled', 'rejected') then
    return 'ignored';
  elsif a.state in ('result_received', 'done') then
    return 'noop';
  elsif a.state = 'prepared' then
    raise exception 'Tentative pas encore envoyée' using errcode = '22023';
  end if;
  update private.provider_requests set state = 'result_received', result = p_result, result_at = now() where id = p_attempt;
  update public.generation_jobs set status = 'running', started_at = coalesce(started_at, now()) where id = v_job and status = 'queued';
  return 'stored';
end $$;

-- Livraison ATOMIQUE : verrou du job, tentative non remplacée, visuels insérés, tentative terminée, coût compté une seule fois.
-- p_visuals : [{slot, kind, spec, scene_path, files_expire_at}]. outcome : done | noop | ignored.
-- ignored = tentative remplacée/annulée (ou job déjà terminé) : aucun visuel, mais le coût réel est enregistré (absorbé par Pubeka).
create or replace function private.finish_attempt(p_attempt uuid, p_outcome text, p_cost_usd numeric, p_visuals jsonb default '[]')
returns table (outcome text, remaining int, delivered int)
language plpgsql security definer set search_path = '' as $$
declare
  v_job uuid; j public.generation_jobs%rowtype; a private.provider_requests%rowtype;
  v_remaining int; v_delivered int; v_len int; v_bad int;
begin
  if p_outcome not in ('delivered', 'failed', 'nsfw') then
    raise exception 'Issue invalide' using errcode = '22023';
  end if;
  if p_cost_usd is null or p_cost_usd < 0 then
    raise exception 'Coût invalide' using errcode = '22023';
  end if;
  select r.generation_job_id into v_job from private.provider_requests r where r.id = p_attempt;
  if v_job is null then
    raise exception 'Tentative introuvable' using errcode = 'P0002';
  end if;
  select * into j from public.generation_jobs where id = v_job for update;
  select * into a from private.provider_requests where id = p_attempt for update;

  if a.state = 'prepared' then
    raise exception 'Tentative pas encore envoyée' using errcode = '22023';
  end if;
  if a.state = 'done' then
    select count(*) filter (where finished_at is null)::int into v_remaining from private.provider_requests where generation_job_id = v_job;
    select count(*)::int into v_delivered from public.visuals where generation_job_id = v_job;
    return query select 'noop'::text, v_remaining, v_delivered;
    return;
  end if;

  if a.state in ('superseded', 'canceled', 'rejected') or j.status not in ('queued', 'running') then
    if a.cost_usd is null then
      update private.provider_requests set cost_usd = p_cost_usd where id = p_attempt;
      perform private.add_provider_usage(a.provider_code, p_cost_usd, p_outcome <> 'delivered');
    end if;
    select count(*) filter (where finished_at is null)::int into v_remaining from private.provider_requests where generation_job_id = v_job;
    select count(*)::int into v_delivered from public.visuals where generation_job_id = v_job;
    return query select 'ignored'::text, v_remaining, v_delivered;
    return;
  end if;

  v_len := coalesce(jsonb_array_length(p_visuals), 0);
  if p_outcome = 'delivered' then
    if v_len not between 1 and a.expected_count then
      raise exception 'Nombre de visuels invalide pour cette tentative' using errcode = '22023';
    end if;
    select count(*)::int into v_bad from jsonb_array_elements(p_visuals) v
     where not (
       case when (v ->> 'slot') ~ '^[0-9]{1,2}$' then (v ->> 'slot')::int end between a.slot and a.slot + a.expected_count - 1
       and v ->> 'kind' in ('image', 'video')
       and jsonb_typeof(v -> 'spec') = 'object'
       and left(coalesce(v ->> 'scene_path', ''), 37) = j.workspace_id::text || '/'
       and strpos(coalesce(v ->> 'scene_path', ''), '\') = 0
       and not exists (select 1 from unnest(string_to_array(coalesce(v ->> 'scene_path', ''), '/')) seg where seg in ('', '.', '..'))
     );
    if v_bad > 0 then
      raise exception 'Visuel invalide (créneau, type, spec ou chemin hors de l''espace)' using errcode = '22023';
    end if;
    insert into public.visuals (workspace_id, page_id, generation_job_id, slot, kind, spec, scene_path, files_expire_at)
    select j.workspace_id, j.page_id, v_job, (v ->> 'slot')::int, v ->> 'kind', v -> 'spec', v ->> 'scene_path',
           nullif(v ->> 'files_expire_at', '')::timestamptz
      from jsonb_array_elements(p_visuals) v
    on conflict (generation_job_id, slot) do nothing;
  elsif v_len <> 0 then
    raise exception 'Aucun visuel pour un échec' using errcode = '22023';
  end if;

  update private.provider_requests
     set state = 'done', outcome = p_outcome, finished_at = now(), result_at = coalesce(result_at, now()),
         cost_usd = coalesce(cost_usd, p_cost_usd)
   where id = p_attempt;
  if a.cost_usd is null then
    perform private.add_provider_usage(a.provider_code, p_cost_usd, p_outcome <> 'delivered');
  end if;
  update public.generation_jobs set status = 'running', started_at = coalesce(started_at, now()) where id = v_job and status = 'queued';

  select count(*) filter (where finished_at is null)::int into v_remaining from private.provider_requests where generation_job_id = v_job;
  select count(*)::int into v_delivered from public.visuals where generation_job_id = v_job;
  return query select 'done'::text, v_remaining, v_delivered;
end $$;

-- Compte une tentative de collecte (copie du fichier) : EC-CRED-07 (3 essais espacés). Retourne le total.
create or replace function private.record_collect_try(p_attempt uuid)
returns int language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  update private.provider_requests set collect_attempts = collect_attempts + 1 where id = p_attempt returning collect_attempts into n;
  if n is null then
    raise exception 'Tentative introuvable' using errcode = 'P0002';
  end if;
  return n;
end $$;

-- ---------------------------------------------------------------------
-- F. Fin de la génération, annulation, abandon
-- ---------------------------------------------------------------------
-- outcome : finalized | pending (une tentative n'est pas terminée) | noop (déjà terminée : rejouable sans effet).
create or replace function private.finalize_generation(p_job uuid, p_error text default null)
returns table (outcome text, job_status text, credits_released int)
language plpgsql security definer set search_path = '' as $$
declare j public.generation_jobs%rowtype; s record;
begin
  select * into j from public.generation_jobs where id = p_job for update;
  if not found then
    raise exception 'Génération introuvable' using errcode = 'P0002';
  end if;
  if j.status not in ('queued', 'running') then
    return query select 'noop'::text, j.status::text, 0;
    return;
  end if;
  if exists (select 1 from private.provider_requests r where r.generation_job_id = p_job and r.finished_at is null) then
    return query select 'pending'::text, j.status::text, 0;
    return;
  end if;
  select * into s from private.settle_generation(p_job, p_error);
  return query select 'finalized'::text, s.job_status, s.credits_released;
end $$;

-- Annulation demandée par le client : possible seulement si RIEN n'a commencé (job queued, aucune tentative en envoi,
-- ambiguë, avec résultat ou terminée). Job + tentatives + crédits dans la même transaction.
-- outcome : canceled | conflict | noop (déjà annulée).
create or replace function private.cancel_generation(p_job uuid, p_workspace uuid)
returns table (outcome text, credits_released int)
language plpgsql security definer set search_path = '' as $$
declare j public.generation_jobs%rowtype; v_released int;
begin
  select * into j from public.generation_jobs where id = p_job and workspace_id = p_workspace for update;
  if not found then
    raise exception 'Génération introuvable' using errcode = 'P0002';
  end if;
  if j.status = 'canceled' then
    return query select 'noop'::text, 0;
    return;
  end if;
  if j.status <> 'queued' or exists (
       select 1 from private.provider_requests r
        where r.generation_job_id = p_job and r.state in ('sending', 'ambiguous', 'result_received', 'done')) then
    return query select 'conflict'::text, 0;
    return;
  end if;
  update private.provider_requests set state = 'canceled', finished_at = now() where generation_job_id = p_job and finished_at is null;
  update public.generation_jobs set status = 'canceled', finished_at = now() where id = p_job;
  v_released := private.release_credits(j.ledger_key, null);
  return query select 'canceled'::text, v_released;
end $$;

-- Abandon (aucun résultat dans le délai) : les tentatives encore ouvertes sont annulées (un résultat tardif sera ignoré,
-- son coût enregistré), puis la règle finale s'applique : rien livré = tout rendu ; sinon libération partielle.
-- outcome : abandoned | collecting (un résultat est reçu, la collecte finit d'abord) | noop.
create or replace function private.abandon_generation(p_job uuid, p_workspace uuid, p_error text default 'generation_abandoned')
returns table (outcome text, job_status text, credits_released int)
language plpgsql security definer set search_path = '' as $$
declare j public.generation_jobs%rowtype; s record;
begin
  select * into j from public.generation_jobs where id = p_job and workspace_id = p_workspace for update;
  if not found then
    raise exception 'Génération introuvable' using errcode = 'P0002';
  end if;
  if j.status not in ('queued', 'running') then
    return query select 'noop'::text, j.status::text, 0;
    return;
  end if;
  -- Un résultat est arrivé : la collecte finit d'abord (3 essais au plus, reprise par stuck_attempts). Filet : au-delà d'une heure
  -- sans fin de collecte, l'abandon reprend la main, aucun état ne reste bloqué.
  if exists (select 1 from private.provider_requests r
              where r.generation_job_id = p_job and r.state = 'result_received' and r.result_at > now() - interval '1 hour') then
    return query select 'collecting'::text, j.status::text, 0;
    return;
  end if;
  update private.provider_requests set state = 'canceled', finished_at = now() where generation_job_id = p_job and finished_at is null;
  select * into s from private.settle_generation(p_job, p_error);
  return query select 'abandoned'::text, s.job_status, s.credits_released;
end $$;

-- Bascule vers le modèle de secours (EC-CRED-09). Une libération sur l'ancienne clé, une réservation sur une nouvelle clé :
-- si la réservation échoue, TOUT est annulé (sous-bloc) et rien n'est rendu.
-- outcome : accepted | already_accepted | too_late | not_offered | insufficient | budget | unavailable. Si accepted : nouvelle clé du registre.
create or replace function private.accept_fallback(p_job uuid, p_workspace uuid, p_model_id text, p_credits int, p_attempts jsonb)
returns table (outcome text, ledger_key uuid)
language plpgsql security definer set search_path = '' as $$
declare
  j public.generation_jobs%rowtype;
  v_provider text; v_pstatus text; v_mstatus text; v_caps text[]; v_est numeric; v_budget numeric; v_used numeric; v_key uuid;
  v_month date := (date_trunc('month', now() at time zone 'utc'))::date;
begin
  select * into j from public.generation_jobs where id = p_job and workspace_id = p_workspace for update;   -- 0) job
  if not found then
    raise exception 'Génération introuvable' using errcode = 'P0002';
  end if;
  if j.fallback_accepted then
    return query select 'already_accepted'::text, j.ledger_key;
    return;
  end if;
  if j.status not in ('queued', 'running') or exists (
       select 1 from private.provider_requests r where r.generation_job_id = p_job and r.state in ('result_received', 'done')) then
    return query select 'too_late'::text, null::uuid;
    return;
  end if;
  if not j.fallback_offered then
    return query select 'not_offered'::text, null::uuid;   -- la bascule n'a jamais été proposée au client
    return;
  end if;
  if p_model_id = j.model_id then
    raise exception 'Le modèle de secours doit être différent' using errcode = '22023';
  end if;
  if p_credits is null or p_credits < j.count then
    raise exception 'Crédits invalides : au moins un crédit par visuel' using errcode = '22023';
  end if;
  select m.provider_code, pr.status, m.status::text, m.capabilities into v_provider, v_pstatus, v_mstatus, v_caps
    from public.media_models m join public.media_providers pr on pr.code = m.provider_code where m.id = p_model_id;
  if v_provider is null then
    raise exception 'Modèle inconnu' using errcode = 'P0002';
  end if;
  if v_mstatus <> 'active' or not (j.capability = any (v_caps)) then
    return query select 'unavailable'::text, null::uuid;
    return;
  end if;
  v_est := private.estimate_attempts(p_model_id, j.level, j.duration_s, j.count, p_attempts);
  perform pg_advisory_xact_lock(hashtextextended('provider:' || v_provider, 0));   -- 1) fournisseur
  if v_pstatus <> 'active' then
    return query select 'unavailable'::text, null::uuid;
    return;
  end if;
  begin
    -- Les anciennes tentatives sont remplacées d'abord : leur estimation n'est plus engagée. Un résultat d'origine
    -- qui arrive ensuite est ignoré (son coût est quand même enregistré).
    update private.provider_requests set state = 'superseded', finished_at = now() where generation_job_id = p_job and finished_at is null;
    select pr.monthly_budget_usd,
           coalesce((select u.spent_usd from public.provider_usage u where u.provider_code = pr.code and u.month = v_month), 0)
         + coalesce((select sum(r.est_cost_usd) from private.provider_requests r where r.provider_code = pr.code and r.finished_at is null), 0)
      into v_budget, v_used from public.media_providers pr where pr.code = v_provider;
    if v_used + v_est > v_budget then
      raise exception 'Budget du fournisseur de secours atteint' using errcode = 'PB002';
    end if;
    perform private.release_credits(j.ledger_key, null);                  -- 2) espace : une libération sur l'ancienne clé
    v_key := gen_random_uuid();
    if not private.reserve_credits(p_workspace, p_credits, v_key) then   --    une réservation sur la nouvelle
      raise exception 'Solde insuffisant' using errcode = 'PB001';
    end if;
    update public.generation_jobs
       set model_id = p_model_id, credits_reserved = p_credits, ledger_key = v_key,
           fallback_accepted = true, fallback_accepted_at = now(), queue_position = null
     where id = p_job;
    perform private.insert_attempts(p_job, v_provider, p_model_id, 'fallback', p_attempts);
  exception
    when sqlstate 'PB001' then
      return query select 'insufficient'::text, null::uuid;
      return;
    when sqlstate 'PB002' then
      return query select 'budget'::text, null::uuid;
      return;
  end;
  return query select 'accepted'::text, v_key;
end $$;

-- La bascule est proposée au client (attente trop longue, panne, solde bas, budget). Retourne true si elle vient d'être posée.
create or replace function private.offer_fallback(p_job uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  update public.generation_jobs set fallback_offered = true
   where id = p_job and status in ('queued', 'running') and not fallback_accepted and not fallback_offered;
  get diagnostics n = row_count;
  return n = 1;
end $$;

-- ---------------------------------------------------------------------
-- G. Lectures (reprise, ménage, budget) : security invoker, réservées à service_role
-- ---------------------------------------------------------------------
create or replace function private.attempts_of_job(p_job uuid, p_workspace uuid)
returns table (id uuid, generation_job_id uuid, workspace_id uuid, provider_code text, request_id text, model_id text, slot int,
               expected_count int, role text, state text, outcome text, est_cost_usd numeric, cost_usd numeric, result jsonb,
               collect_attempts int, created_at timestamptz, sending_at timestamptz, sent_at timestamptz, result_at timestamptz,
               finished_at timestamptz)
language sql stable set search_path = '' as $$
  select r.id, r.generation_job_id, g.workspace_id, r.provider_code, r.request_id, r.model_id, r.slot, r.expected_count, r.role,
         r.state, r.outcome, r.est_cost_usd, r.cost_usd, r.result, r.collect_attempts, r.created_at, r.sending_at, r.sent_at,
         r.result_at, r.finished_at
    from private.provider_requests r join public.generation_jobs g on g.id = r.generation_job_id
   where r.generation_job_id = p_job and g.workspace_id = p_workspace
   order by r.slot, r.created_at
$$;

-- Tentatives à reprendre (jamais d'envoi ici) : prepared trop ancienne, sending trop ancien, sent sans résultat, result_received non collecté.
create or replace function private.stuck_attempts(p_now timestamptz default now(), p_prepared_s int default 120, p_sending_s int default 120,
                                                  p_sent_s int default 300, p_result_s int default 60, p_limit int default 200)
returns table (id uuid, generation_job_id uuid, workspace_id uuid, provider_code text, request_id text, model_id text, slot int,
               expected_count int, role text, state text, outcome text, est_cost_usd numeric, cost_usd numeric, result jsonb,
               collect_attempts int, created_at timestamptz, sending_at timestamptz, sent_at timestamptz, result_at timestamptz,
               finished_at timestamptz)
language sql stable set search_path = '' as $$
  select r.id, r.generation_job_id, g.workspace_id, r.provider_code, r.request_id, r.model_id, r.slot, r.expected_count, r.role,
         r.state, r.outcome, r.est_cost_usd, r.cost_usd, r.result, r.collect_attempts, r.created_at, r.sending_at, r.sent_at,
         r.result_at, r.finished_at
    from private.provider_requests r join public.generation_jobs g on g.id = r.generation_job_id
   where g.status in ('queued', 'running') and r.finished_at is null and (
         (r.state = 'prepared'        and r.created_at < p_now - make_interval(secs => p_prepared_s))
      or (r.state = 'sending'         and r.sending_at < p_now - make_interval(secs => p_sending_s))
      or (r.state = 'sent'            and r.sent_at    < p_now - make_interval(secs => p_sent_s))
      or (r.state = 'result_received' and r.result_at  < p_now - make_interval(secs => p_result_s)))
   order by r.created_at
   limit least(greatest(p_limit, 1), 1000)
$$;

-- Générations sans résultat après le délai d'abandon (image : durée absente ; vidéo : durée présente). Le délai repart de la
-- bascule acceptée ; une génération dont un résultat vient d'arriver (collecte en cours) n'y figure pas.
create or replace function private.overdue_generations(p_now timestamptz, p_image_minutes int, p_video_minutes int, p_limit int default 200)
returns table (job_id uuid, workspace_id uuid, model_id text, capability text, queued_at timestamptz, job_status text)
language sql stable set search_path = '' as $$
  select g.id, g.workspace_id, g.model_id, g.capability, g.queued_at, g.status::text
    from public.generation_jobs g
   where g.status in ('queued', 'running')
     and coalesce(g.fallback_accepted_at, g.queued_at)
         < p_now - make_interval(mins => case when g.duration_s is null then p_image_minutes else p_video_minutes end)
     and not exists (select 1 from private.provider_requests r
                      where r.generation_job_id = g.id and r.state = 'result_received' and r.result_at > p_now - interval '1 hour')
   order by g.queued_at
   limit least(greatest(p_limit, 1), 1000)
$$;

-- Générations en attente plus longtemps que `max_wait_seconds` de leur règle de routage : la bascule doit être proposée.
create or replace function private.waiting_generations(p_now timestamptz default now(), p_limit int default 200)
returns table (job_id uuid, workspace_id uuid, model_id text, capability text, queued_at timestamptz)
language sql stable set search_path = '' as $$
  select g.id, g.workspace_id, g.model_id, g.capability, g.queued_at
    from public.generation_jobs g join public.routing_rules rr on rr.capability = g.capability and rr.active
   where g.status = 'queued' and not g.fallback_offered and not g.fallback_accepted
     and g.queued_at < p_now - make_interval(secs => rr.max_wait_seconds)
   order by g.queued_at
   limit least(greatest(p_limit, 1), 1000)
$$;

-- Budget du mois, engagements et solde de chaque fournisseur. Solde absent ou jamais vérifié : balance_usd est null
-- (le code ne le traite JAMAIS comme « bas »). Renseigné par la session S31.
create or replace function private.provider_budget_state(p_now timestamptz default now())
returns table (provider_code text, status text, monthly_budget_usd numeric, spent_usd numeric, committed_usd numeric,
               balance_usd numeric, balance_checked_at timestamptz, unconfirmed_usd numeric)
language sql stable set search_path = '' as $$
  select pr.code, pr.status, pr.monthly_budget_usd,
         coalesce((select u.spent_usd from public.provider_usage u
                    where u.provider_code = pr.code and u.month = (date_trunc('month', p_now at time zone 'utc'))::date), 0),
         coalesce((select sum(r.est_cost_usd) from private.provider_requests r
                    where r.provider_code = pr.code and r.finished_at is null), 0),
         b.balance_usd, b.checked_at,
         -- Estimation des tentatives envoyées puis annulées ou remplacées sans résultat : un coût possible, NON confirmé,
         -- à rapprocher de la facture du fournisseur (S31). Jamais compté dans le dépensé ni dans l'engagé.
         coalesce((select sum(r.est_cost_usd) from private.provider_requests r
                    where r.provider_code = pr.code and r.state in ('canceled', 'superseded') and r.sending_at is not null
                      and r.cost_usd is null
                      and r.finished_at >= date_trunc('month', p_now at time zone 'utc') at time zone 'utc'
                      and r.finished_at <  (date_trunc('month', p_now at time zone 'utc') + interval '1 month') at time zone 'utc'), 0)
    from public.media_providers pr left join private.provider_balances b on b.provider_code = pr.code
   order by pr.code
$$;

-- Ménage à 7 jours (TR-DON-02), en deux temps : le visuel est RÉSERVÉ (files_purge_claimed_at), le code supprime les fichiers
-- (un fichier déjà absent est un succès), puis confirme. Suppression échouée = pas de confirmation : la réservation expire
-- après p_lease_s secondes et le visuel est repris. Jamais un visuel utilisé dans une campagne.
create or replace function private.claim_expired_visuals(p_now timestamptz, p_limit int default 200, p_lease_s int default 3600)
returns table (visual_id uuid, workspace_id uuid, scene_path text, render_paths jsonb)
language plpgsql security definer set search_path = '' as $$
begin
  return query
  with claimed as (
    update public.visuals v set files_purge_claimed_at = p_now
     where v.id in (select x.id from public.visuals x
                     where x.files_expire_at <= p_now and x.files_deleted_at is null and not x.used_in_campaign
                       and (x.files_purge_claimed_at is null or x.files_purge_claimed_at < p_now - make_interval(secs => greatest(p_lease_s, 0)))
                     order by x.files_expire_at limit least(greatest(p_limit, 1), 1000) for update skip locked)
    returning v.id, v.workspace_id, v.scene_path, v.render_paths
  )
  select c.id, c.workspace_id, c.scene_path, c.render_paths from claimed c;
end $$;

-- Suppression des fichiers confirmée : files_deleted_at est posé (définitif). Seuls les visuels réservés et non utilisés.
-- Retourne le nombre de visuels marqués.
create or replace function private.confirm_visuals_deleted(p_ids uuid[], p_now timestamptz default now())
returns int language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  update public.visuals set files_deleted_at = p_now
   where id = any (p_ids) and files_deleted_at is null and files_purge_claimed_at is not null and not used_in_campaign;
  get diagnostics n = row_count;
  return n;
end $$;

-- ---------------------------------------------------------------------
-- H. Droits : private (service_role seulement)
-- ---------------------------------------------------------------------
revoke all on function private.estimate_attempts(text, public.quality_level, int, int, jsonb)               from public, anon, authenticated;
revoke all on function private.insert_attempts(uuid, text, text, text, jsonb)                              from public, anon, authenticated;
revoke all on function private.add_provider_usage(text, numeric, boolean)                                  from public, anon, authenticated;
revoke all on function private.settle_generation(uuid, text)                                               from public, anon, authenticated;
revoke all on function private.create_generation(uuid, uuid, uuid, text, text, public.quality_level, int, int, jsonb, uuid, int) from public, anon, authenticated;
revoke all on function private.claim_attempt(uuid)                                                         from public, anon, authenticated;
revoke all on function private.mark_attempt_sent(uuid, text)                                               from public, anon, authenticated;
revoke all on function private.mark_attempt_ambiguous(uuid)                                                from public, anon, authenticated;
revoke all on function private.mark_attempt_rejected(uuid)                                                 from public, anon, authenticated;
revoke all on function private.mark_generation_running(uuid, timestamptz)                                  from public, anon, authenticated;
revoke all on function private.store_attempt_result(uuid, jsonb)                                           from public, anon, authenticated;
revoke all on function private.finish_attempt(uuid, text, numeric, jsonb)                                  from public, anon, authenticated;
revoke all on function private.record_collect_try(uuid)                                                    from public, anon, authenticated;
revoke all on function private.finalize_generation(uuid, text)                                             from public, anon, authenticated;
revoke all on function private.cancel_generation(uuid, uuid)                                               from public, anon, authenticated;
revoke all on function private.abandon_generation(uuid, uuid, text)                                        from public, anon, authenticated;
revoke all on function private.accept_fallback(uuid, uuid, text, int, jsonb)                               from public, anon, authenticated;
revoke all on function private.offer_fallback(uuid)                                                        from public, anon, authenticated;
revoke all on function private.attempts_of_job(uuid, uuid)                                                 from public, anon, authenticated;
revoke all on function private.stuck_attempts(timestamptz, int, int, int, int, int)                        from public, anon, authenticated;
revoke all on function private.overdue_generations(timestamptz, int, int, int)                             from public, anon, authenticated;
revoke all on function private.waiting_generations(timestamptz, int)                                       from public, anon, authenticated;
revoke all on function private.provider_budget_state(timestamptz)                                          from public, anon, authenticated;
revoke all on function private.claim_expired_visuals(timestamptz, int, int)                                from public, anon, authenticated;
revoke all on function private.confirm_visuals_deleted(uuid[], timestamptz)                                from public, anon, authenticated;

grant execute on function private.estimate_attempts(text, public.quality_level, int, int, jsonb)            to service_role;
grant execute on function private.insert_attempts(uuid, text, text, text, jsonb)                           to service_role;
grant execute on function private.add_provider_usage(text, numeric, boolean)                               to service_role;
grant execute on function private.settle_generation(uuid, text)                                            to service_role;
grant execute on function private.create_generation(uuid, uuid, uuid, text, text, public.quality_level, int, int, jsonb, uuid, int) to service_role;
grant execute on function private.claim_attempt(uuid)                                                      to service_role;
grant execute on function private.mark_attempt_sent(uuid, text)                                            to service_role;
grant execute on function private.mark_attempt_ambiguous(uuid)                                             to service_role;
grant execute on function private.mark_attempt_rejected(uuid)                                              to service_role;
grant execute on function private.mark_generation_running(uuid, timestamptz)                               to service_role;
grant execute on function private.store_attempt_result(uuid, jsonb)                                        to service_role;
grant execute on function private.finish_attempt(uuid, text, numeric, jsonb)                               to service_role;
grant execute on function private.record_collect_try(uuid)                                                 to service_role;
grant execute on function private.finalize_generation(uuid, text)                                          to service_role;
grant execute on function private.cancel_generation(uuid, uuid)                                            to service_role;
grant execute on function private.abandon_generation(uuid, uuid, text)                                     to service_role;
grant execute on function private.accept_fallback(uuid, uuid, text, int, jsonb)                            to service_role;
grant execute on function private.offer_fallback(uuid)                                                     to service_role;
grant execute on function private.attempts_of_job(uuid, uuid)                                              to service_role;
grant execute on function private.stuck_attempts(timestamptz, int, int, int, int, int)                     to service_role;
grant execute on function private.overdue_generations(timestamptz, int, int, int)                          to service_role;
grant execute on function private.waiting_generations(timestamptz, int)                                    to service_role;
grant execute on function private.provider_budget_state(timestamptz)                                       to service_role;
grant execute on function private.claim_expired_visuals(timestamptz, int, int)                             to service_role;
grant execute on function private.confirm_visuals_deleted(uuid[], timestamptz)                             to service_role;

-- ---------------------------------------------------------------------
-- I. Enrobages publics (security invoker) : l'API Supabase n'expose que public. service_role SEULEMENT.
-- ---------------------------------------------------------------------
create or replace function public.create_generation(
  p_workspace uuid, p_created_by uuid, p_idempotency_key uuid,
  p_capability text, p_model_id text, p_level public.quality_level,
  p_count int, p_credits int, p_attempts jsonb,
  p_page uuid default null, p_duration_s int default null)
returns table (outcome text, job_id uuid) language sql security invoker set search_path = '' as $$
  select * from private.create_generation(p_workspace, p_created_by, p_idempotency_key, p_capability, p_model_id, p_level, p_count, p_credits, p_attempts, p_page, p_duration_s) $$;
create or replace function public.claim_attempt(p_attempt uuid)
returns boolean language sql security invoker set search_path = '' as $$ select private.claim_attempt(p_attempt) $$;
create or replace function public.mark_attempt_sent(p_attempt uuid, p_request_id text)
returns text language sql security invoker set search_path = '' as $$ select private.mark_attempt_sent(p_attempt, p_request_id) $$;
create or replace function public.mark_attempt_ambiguous(p_attempt uuid)
returns boolean language sql security invoker set search_path = '' as $$ select private.mark_attempt_ambiguous(p_attempt) $$;
create or replace function public.mark_attempt_rejected(p_attempt uuid)
returns boolean language sql security invoker set search_path = '' as $$ select private.mark_attempt_rejected(p_attempt) $$;
create or replace function public.mark_generation_running(p_attempt uuid, p_started_at timestamptz default now())
returns boolean language sql security invoker set search_path = '' as $$ select private.mark_generation_running(p_attempt, p_started_at) $$;
create or replace function public.store_attempt_result(p_attempt uuid, p_result jsonb)
returns text language sql security invoker set search_path = '' as $$ select private.store_attempt_result(p_attempt, p_result) $$;
create or replace function public.finish_attempt(p_attempt uuid, p_outcome text, p_cost_usd numeric, p_visuals jsonb default '[]')
returns table (outcome text, remaining int, delivered int) language sql security invoker set search_path = '' as $$
  select * from private.finish_attempt(p_attempt, p_outcome, p_cost_usd, p_visuals) $$;
create or replace function public.record_collect_try(p_attempt uuid)
returns int language sql security invoker set search_path = '' as $$ select private.record_collect_try(p_attempt) $$;
create or replace function public.finalize_generation(p_job uuid, p_error text default null)
returns table (outcome text, job_status text, credits_released int) language sql security invoker set search_path = '' as $$
  select * from private.finalize_generation(p_job, p_error) $$;
create or replace function public.cancel_generation(p_job uuid, p_workspace uuid)
returns table (outcome text, credits_released int) language sql security invoker set search_path = '' as $$
  select * from private.cancel_generation(p_job, p_workspace) $$;
create or replace function public.abandon_generation(p_job uuid, p_workspace uuid, p_error text default 'generation_abandoned')
returns table (outcome text, job_status text, credits_released int) language sql security invoker set search_path = '' as $$
  select * from private.abandon_generation(p_job, p_workspace, p_error) $$;
create or replace function public.accept_fallback(p_job uuid, p_workspace uuid, p_model_id text, p_credits int, p_attempts jsonb)
returns table (outcome text, ledger_key uuid) language sql security invoker set search_path = '' as $$
  select * from private.accept_fallback(p_job, p_workspace, p_model_id, p_credits, p_attempts) $$;
create or replace function public.offer_fallback(p_job uuid)
returns boolean language sql security invoker set search_path = '' as $$ select private.offer_fallback(p_job) $$;
create or replace function public.attempts_of_job(p_job uuid, p_workspace uuid)
returns table (id uuid, generation_job_id uuid, workspace_id uuid, provider_code text, request_id text, model_id text, slot int,
               expected_count int, role text, state text, outcome text, est_cost_usd numeric, cost_usd numeric, result jsonb,
               collect_attempts int, created_at timestamptz, sending_at timestamptz, sent_at timestamptz, result_at timestamptz,
               finished_at timestamptz)
language sql stable security invoker set search_path = '' as $$ select * from private.attempts_of_job(p_job, p_workspace) $$;
create or replace function public.stuck_attempts(p_now timestamptz default now(), p_prepared_s int default 120, p_sending_s int default 120,
                                                 p_sent_s int default 300, p_result_s int default 60, p_limit int default 200)
returns table (id uuid, generation_job_id uuid, workspace_id uuid, provider_code text, request_id text, model_id text, slot int,
               expected_count int, role text, state text, outcome text, est_cost_usd numeric, cost_usd numeric, result jsonb,
               collect_attempts int, created_at timestamptz, sending_at timestamptz, sent_at timestamptz, result_at timestamptz,
               finished_at timestamptz)
language sql stable security invoker set search_path = '' as $$
  select * from private.stuck_attempts(p_now, p_prepared_s, p_sending_s, p_sent_s, p_result_s, p_limit) $$;
create or replace function public.overdue_generations(p_now timestamptz, p_image_minutes int, p_video_minutes int, p_limit int default 200)
returns table (job_id uuid, workspace_id uuid, model_id text, capability text, queued_at timestamptz, job_status text)
language sql stable security invoker set search_path = '' as $$
  select * from private.overdue_generations(p_now, p_image_minutes, p_video_minutes, p_limit) $$;
create or replace function public.waiting_generations(p_now timestamptz default now(), p_limit int default 200)
returns table (job_id uuid, workspace_id uuid, model_id text, capability text, queued_at timestamptz)
language sql stable security invoker set search_path = '' as $$ select * from private.waiting_generations(p_now, p_limit) $$;
create or replace function public.provider_budget_state(p_now timestamptz default now())
returns table (provider_code text, status text, monthly_budget_usd numeric, spent_usd numeric, committed_usd numeric,
               balance_usd numeric, balance_checked_at timestamptz, unconfirmed_usd numeric)
language sql stable security invoker set search_path = '' as $$ select * from private.provider_budget_state(p_now) $$;
create or replace function public.claim_expired_visuals(p_now timestamptz, p_limit int default 200, p_lease_s int default 3600)
returns table (visual_id uuid, workspace_id uuid, scene_path text, render_paths jsonb)
language sql security invoker set search_path = '' as $$ select * from private.claim_expired_visuals(p_now, p_limit, p_lease_s) $$;
create or replace function public.confirm_visuals_deleted(p_ids uuid[], p_now timestamptz default now())
returns int language sql security invoker set search_path = '' as $$ select private.confirm_visuals_deleted(p_ids, p_now) $$;

revoke all on function public.create_generation(uuid, uuid, uuid, text, text, public.quality_level, int, int, jsonb, uuid, int) from public, anon, authenticated;
revoke all on function public.claim_attempt(uuid)                                    from public, anon, authenticated;
revoke all on function public.mark_attempt_sent(uuid, text)                          from public, anon, authenticated;
revoke all on function public.mark_attempt_ambiguous(uuid)                           from public, anon, authenticated;
revoke all on function public.mark_attempt_rejected(uuid)                            from public, anon, authenticated;
revoke all on function public.mark_generation_running(uuid, timestamptz)             from public, anon, authenticated;
revoke all on function public.store_attempt_result(uuid, jsonb)                      from public, anon, authenticated;
revoke all on function public.finish_attempt(uuid, text, numeric, jsonb)             from public, anon, authenticated;
revoke all on function public.record_collect_try(uuid)                               from public, anon, authenticated;
revoke all on function public.finalize_generation(uuid, text)                        from public, anon, authenticated;
revoke all on function public.cancel_generation(uuid, uuid)                          from public, anon, authenticated;
revoke all on function public.abandon_generation(uuid, uuid, text)                   from public, anon, authenticated;
revoke all on function public.accept_fallback(uuid, uuid, text, int, jsonb)          from public, anon, authenticated;
revoke all on function public.offer_fallback(uuid)                                   from public, anon, authenticated;
revoke all on function public.attempts_of_job(uuid, uuid)                            from public, anon, authenticated;
revoke all on function public.stuck_attempts(timestamptz, int, int, int, int, int)   from public, anon, authenticated;
revoke all on function public.overdue_generations(timestamptz, int, int, int)        from public, anon, authenticated;
revoke all on function public.waiting_generations(timestamptz, int)                  from public, anon, authenticated;
revoke all on function public.provider_budget_state(timestamptz)                     from public, anon, authenticated;
revoke all on function public.claim_expired_visuals(timestamptz, int, int)           from public, anon, authenticated;
revoke all on function public.confirm_visuals_deleted(uuid[], timestamptz)           from public, anon, authenticated;

grant execute on function public.create_generation(uuid, uuid, uuid, text, text, public.quality_level, int, int, jsonb, uuid, int) to service_role;
grant execute on function public.claim_attempt(uuid)                                 to service_role;
grant execute on function public.mark_attempt_sent(uuid, text)                       to service_role;
grant execute on function public.mark_attempt_ambiguous(uuid)                        to service_role;
grant execute on function public.mark_attempt_rejected(uuid)                         to service_role;
grant execute on function public.mark_generation_running(uuid, timestamptz)          to service_role;
grant execute on function public.store_attempt_result(uuid, jsonb)                   to service_role;
grant execute on function public.finish_attempt(uuid, text, numeric, jsonb)          to service_role;
grant execute on function public.record_collect_try(uuid)                            to service_role;
grant execute on function public.finalize_generation(uuid, text)                     to service_role;
grant execute on function public.cancel_generation(uuid, uuid)                       to service_role;
grant execute on function public.abandon_generation(uuid, uuid, text)                to service_role;
grant execute on function public.accept_fallback(uuid, uuid, text, int, jsonb)       to service_role;
grant execute on function public.offer_fallback(uuid)                                to service_role;
grant execute on function public.attempts_of_job(uuid, uuid)                         to service_role;
grant execute on function public.stuck_attempts(timestamptz, int, int, int, int, int) to service_role;
grant execute on function public.overdue_generations(timestamptz, int, int, int)     to service_role;
grant execute on function public.waiting_generations(timestamptz, int)               to service_role;
grant execute on function public.provider_budget_state(timestamptz)                  to service_role;
grant execute on function public.claim_expired_visuals(timestamptz, int, int)        to service_role;
grant execute on function public.confirm_visuals_deleted(uuid[], timestamptz)        to service_role;

commit;
