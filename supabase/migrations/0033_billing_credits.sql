-- =====================================================================
-- Pubeka — migration 0033 (S24) : crédits du mois, essai, quota de campagnes
-- Avant : aucun crédit du mois n'était attribué ni expiré ; reserve_credits lisait la somme brute (un crédit échu restait utilisable
-- jusqu'au passage d'une tâche) ; release_credits comparait la période la plus RÉCENTE à maintenant (EC-CRED-12 faux après un
-- renouvellement) ; aucun essai ni quota de campagnes n'existait.
--  1. private.billing_month : mois n° k depuis l'ancre, en UTC, dernier jour du mois si besoin (EC-PAY-09), indépendant du fuseau.
--  2. private.settle_credits : sous le verrou de l'espace (celui de reserve_credits), expire puis attribue. Jamais de rattrapage.
--     Appelée par la tâche quotidienne, par reserve_credits et avant la lecture du solde.
--  3. reserve_credits règle d'abord ; release_credits compare l'échéance TOMBÉE entre la réservation et maintenant (EC-CRED-12).
--  4. start_trial : un essai par compte (profiles.trial_used, posé par un déclencheur à toute création d'abonnement, EC-PAY-13).
--  5. private.campaign_quota_uses + hold/release_campaign_quota : une ligne par campagne et par période, pas un compteur.
-- Ordre des verrous : verrou de l'espace (advisory) seul, sauf start_trial : ligne du profil du propriétaire seule (jamais l'un
-- puis l'autre dans le même sens inverse). Fonctions private.* en security definer, search_path vide ; enrobages public.* en
-- security invoker ; exécution réservée à service_role. L'heure est toujours un paramètre (sauf reserve/release, qui gardent now()).
-- Aucune ancienne migration n'est modifiée.
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- A. Mois de facturation (EC-PAY-09)
-- ---------------------------------------------------------------------
-- Début du mois n° k depuis l'ancre `a` (UTC, sans fuseau) : même jour que l'ancre, ou le dernier jour du mois s'il n'existe pas ; heure gardée.
-- Toujours calculé depuis l'ancre (31/01 → 28/02 → 31/03), jamais depuis le mois précédent : aucune dérive.
create or replace function private.billing_month_start(a timestamp, k int)
returns timestamp language sql immutable set search_path = '' as $$
  select (fm.d + (least(extract(day from a)::int, extract(day from (fm.d + interval '1 month' - interval '1 day'))::int) - 1))::date + a::time
  from (select (date_trunc('month', a) + make_interval(months => k))::date as d) fm
$$;

-- Le mois qui contient `p_at`, borne de fin exclue : à l'instant exact de la fin, on est dans le mois suivant.
-- Avant l'ancre : le premier mois.
create or replace function private.billing_month(p_anchor timestamptz, p_at timestamptz)
returns table (month_start timestamptz, month_end timestamptz)
language plpgsql stable set search_path = '' as $$
declare
  a timestamp;
  d timestamp;
  k int;
begin
  if p_anchor is null or p_at is null then
    return;
  end if;
  a := p_anchor at time zone 'UTC';
  d := p_at at time zone 'UTC';
  k := greatest(0, (extract(year from d)::int - extract(year from a)::int) * 12 + extract(month from d)::int - extract(month from a)::int);
  if private.billing_month_start(a, k) > d then
    k := greatest(0, k - 1);
  end if;
  return query select private.billing_month_start(a, k) at time zone 'UTC', private.billing_month_start(a, k + 1) at time zone 'UTC';
end $$;

-- ---------------------------------------------------------------------
-- B. Réglages (app_settings) : jamais de valeur inventée
-- ---------------------------------------------------------------------
create or replace function private.trial_settings()
returns table (campaigns int, visuals int, days int)
language plpgsql stable security definer set search_path = '' as $$
declare
  v jsonb;
  k text;
begin
  select s.value into v from private.app_settings s where s.key = 'trial';
  if v is null or jsonb_typeof(v) <> 'object' then
    raise exception 'Réglage « trial » absent ou illisible' using errcode = '55000';
  end if;
  foreach k in array array['campaigns', 'visuals', 'days'] loop
    if jsonb_typeof(v -> k) is distinct from 'number' or (v ->> k) !~ '^[0-9]{1,4}$' then
      raise exception 'Réglage « trial » illisible : % doit être un entier positif', k using errcode = '55000';
    end if;
  end loop;
  if (v ->> 'days')::int < 1 then
    raise exception 'Réglage « trial » illisible : days doit valoir au moins 1' using errcode = '55000';
  end if;
  return query select (v ->> 'campaigns')::int, (v ->> 'visuals')::int, (v ->> 'days')::int;
end $$;

create or replace function private.billing_settings()
returns table (credit_price_xaf int, trial_campaigns int, trial_visuals int, trial_days int)
language plpgsql stable security definer set search_path = '' as $$
declare
  v jsonb;
begin
  select s.value into v from private.app_settings s where s.key = 'credit_price_xaf';
  if v is null or jsonb_typeof(v) <> 'number' or (v #>> '{}') !~ '^[1-9][0-9]{0,8}$' then
    raise exception 'Réglage « credit_price_xaf » absent ou illisible' using errcode = '55000';
  end if;
  return query select (v #>> '{}')::int, t.campaigns, t.visuals, t.days from private.trial_settings() t;
end $$;

-- ---------------------------------------------------------------------
-- C. Période de facturation d'un espace
-- ---------------------------------------------------------------------
-- 0 ou 1 ligne. Abonnement le plus récent (created_at, id) :
--   essai en cours : période de l'essai, limites de app_settings.trial ;
--   formule active, grace ou canceled dans sa période : le MOIS en cours (non raboté par la fin de l'abonnement) ;
--   sinon : aucune ligne.
create or replace function private.billing_period(p_workspace uuid, p_at timestamptz)
returns table (plan_code text, status public.subscription_status, period_start timestamptz, period_end timestamptz, monthly_credits int, campaigns_limit int)
language plpgsql stable security definer set search_path = '' as $$
#variable_conflict use_column
declare
  s record;
  m record;
  t record;
begin
  select sb.plan_code as s_plan, sb.status as s_status, sb.period_start as s_start, sb.period_end as s_end,
         pl.monthly_credits as s_credits, pl.campaigns_per_period as s_campaigns
    into s
    from public.subscriptions sb join public.plans pl on pl.code = sb.plan_code
    where sb.workspace_id = p_workspace
    order by sb.created_at desc, sb.id desc
    limit 1;
  if s is null or p_at is null or not (s.s_start <= p_at and p_at < s.s_end) then
    return;
  end if;
  if s.s_status = 'trialing' then
    select * into t from private.trial_settings();
    return query select s.s_plan, s.s_status, s.s_start, s.s_end, t.visuals, t.campaigns;
  elsif s.s_status in ('active', 'grace', 'canceled') then
    select * into m from private.billing_month(s.s_start, p_at);
    return query select s.s_plan, s.s_status, m.month_start, m.month_end, s.s_credits, s.s_campaigns;
  end if;
end $$;

-- ---------------------------------------------------------------------
-- D. Expiration et attribution des crédits du mois
-- ---------------------------------------------------------------------
-- Solde mensuel à expirer (une ligne) : solde > 0 et dernière échéance (grant_monthly ou trial du compartiment monthly) échue.
-- Des crédits mensuels sans aucune échéance n'expirent pas. bonus et purchased n'expirent jamais.
create or replace function private.monthly_expiry_due(p_workspace uuid, p_at timestamptz)
returns table (balance int, due_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select b.balance, d.due_at
  from (select coalesce(sum(l.amount), 0)::int as balance
        from public.credit_ledger l where l.workspace_id = p_workspace and l.bucket = 'monthly') b,
       (select max(l.period_end) as due_at
        from public.credit_ledger l
        where l.workspace_id = p_workspace and l.bucket = 'monthly' and l.kind in ('grant_monthly', 'trial')) d
  where b.balance > 0 and d.due_at is not null and d.due_at <= p_at
$$;

-- Attribution due (une ligne) : abonnement le plus récent en active/grace/canceled et dans sa période, formule à plus de 0 crédit,
-- et aucune ligne grant_monthly de l'espace n'a déjà pour échéance la fin du mois en cours. Mois manqués : jamais rattrapés.
create or replace function private.monthly_grant_due(p_workspace uuid, p_at timestamptz)
returns table (month_end timestamptz, credits int)
language sql stable security definer set search_path = '' as $$
  select m.month_end, pl.monthly_credits
  from (select sb.plan_code, sb.status, sb.period_start, sb.period_end
        from public.subscriptions sb where sb.workspace_id = p_workspace
        order by sb.created_at desc, sb.id desc limit 1) s
  join public.plans pl on pl.code = s.plan_code
  cross join lateral private.billing_month(s.period_start, p_at) m
  where s.status in ('active', 'grace', 'canceled')
    and s.period_start <= p_at and p_at < s.period_end
    and pl.monthly_credits > 0
    and not exists (select 1 from public.credit_ledger l
                    where l.workspace_id = p_workspace and l.kind = 'grant_monthly' and l.period_end = m.month_end)
$$;

-- Règle l'espace à l'instant p_at : (a) expire le solde mensuel échu, puis (b) attribue le mois en cours. Idempotente.
-- Le verrou est celui de reserve_credits (réentrant dans la même transaction). Pas de contrainte unique sur grant_monthly : un
-- passage à la formule supérieure (S25) ajoutera une autre ligne de même échéance, le verrou suffit.
-- ATTENTION S25 : lors d'une montée de formule, régler le mois (settle_credits) AVANT d'inscrire les crédits en plus. Sinon la garde
-- « une ligne grant_monthly a déjà cette échéance » croit le mois déjà attribué et la formule ne reçoit jamais ses crédits de base.
create or replace function private.settle_credits(p_workspace uuid, p_at timestamptz)
returns table (expired int, granted int)
language plpgsql security definer set search_path = '' as $$
declare
  e record;
  g record;
  v_expired int := 0;
  v_granted int := 0;
begin
  if p_workspace is null or p_at is null then
    raise exception 'Espace et date obligatoires' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_workspace::text, 0));
  select x.balance, x.due_at into e from private.monthly_expiry_due(p_workspace, p_at) x;
  if e.balance is not null then
    insert into public.credit_ledger (workspace_id, bucket, kind, amount, period_end, reason)
    values (p_workspace, 'monthly', 'expire', -e.balance, e.due_at, 'Fin du mois de crédits : crédits du mois non utilisés expirés');
    v_expired := e.balance;
  end if;
  select x.month_end, x.credits into g from private.monthly_grant_due(p_workspace, p_at) x;
  if g.month_end is not null then
    insert into public.credit_ledger (workspace_id, bucket, kind, amount, period_end)
    values (p_workspace, 'monthly', 'grant_monthly', g.credits, g.month_end);
    v_granted := g.credits;
  end if;
  return query select v_expired, v_granted;
end $$;

-- Espaces qui ont quelque chose à faire (à expirer ou à attribuer), triés par id, après p_after, au plus p_limit.
create or replace function private.workspaces_to_settle_credits(p_at timestamptz, p_limit int, p_after uuid default null)
returns setof uuid
language plpgsql stable security definer set search_path = '' as $$
begin
  if p_at is null or p_limit is null or p_limit < 1 or p_limit > 1000 then
    raise exception 'Date obligatoire et limite entre 1 et 1000' using errcode = '22023';
  end if;
  return query
    select w.id from public.workspaces w
    where (p_after is null or w.id > p_after)
      and (exists (select 1 from private.monthly_expiry_due(w.id, p_at)) or exists (select 1 from private.monthly_grant_due(w.id, p_at)))
    order by w.id
    limit p_limit;
end $$;

-- ---------------------------------------------------------------------
-- E. reserve_credits règle d'abord (même signature, mêmes droits) ; release_credits (EC-CRED-12)
-- ---------------------------------------------------------------------
create or replace function private.reserve_credits(ws uuid, needed int, job uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  b public.credit_bucket;
  avail int;
  take int;
  remaining int := needed;
begin
  if needed is null or needed <= 0 or needed > 500 then
    raise exception 'Montant de crédits invalide' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(ws::text, 0));
  perform private.settle_credits(ws, now());   -- jamais un crédit échu ; le solde lu ci-dessous est juste
  if (select coalesce(sum(amount), 0) from public.credit_ledger where workspace_id = ws) < needed then
    return false;
  end if;
  foreach b in array array['monthly','bonus','purchased']::public.credit_bucket[] loop
    exit when remaining = 0;
    select coalesce(sum(amount), 0) into avail from public.credit_ledger where workspace_id = ws and bucket = b;
    take := least(avail, remaining);
    if take > 0 then
      insert into public.credit_ledger (workspace_id, bucket, kind, amount, generation_job_id)
      values (ws, b, 'reserve', -take, job);
      remaining := remaining - take;
    end if;
  end loop;
  return remaining = 0;
end $$;

-- Identique à 0003 sauf `period_over` : une échéance de crédits du mois (grant_monthly OU trial) est tombée ENTRE la réservation de
-- cette génération et maintenant. Même si un nouveau mois a commencé depuis, les crédits mensuels rendus vont en bonus.
create or replace function private.release_credits(job uuid, amount int default null)
returns int language plpgsql security definer set search_path = '' as $$
declare
  ws uuid;
  reserved int;
  reserved_at timestamptz;
  to_release int;
  b public.credit_bucket;
  in_bucket int;
  take int;
  target public.credit_bucket;
  period_over boolean;
  total int := 0;
begin
  if amount is not null and amount <= 0 then
    raise exception 'Montant de crédits invalide' using errcode = '22023';
  end if;
  select l.workspace_id, -sum(l.amount)::int, min(l.created_at) into ws, reserved, reserved_at
    from public.credit_ledger l where l.generation_job_id = job and l.kind = 'reserve' group by l.workspace_id;
  if ws is null then
    return 0;
  end if;
  perform pg_advisory_xact_lock(hashtextextended(ws::text, 0));
  if exists (select 1 from public.credit_ledger where generation_job_id = job and kind in ('release','consume')) then
    return 0;   -- déjà rendus ou déjà consommés : on ne rend jamais deux fois
  end if;
  to_release := coalesce(amount, reserved);
  if to_release > reserved then
    raise exception 'Libération supérieure à la réservation' using errcode = '22023';
  end if;
  select exists (
    select 1 from public.credit_ledger l
    where l.workspace_id = ws and l.bucket = 'monthly' and l.kind in ('grant_monthly', 'trial')
      and l.period_end > reserved_at and l.period_end <= now()
  ) into period_over;

  -- On rend d'abord les compartiments les plus précieux : achetés, bonus, puis mensuels.
  foreach b in array array['purchased','bonus','monthly']::public.credit_bucket[] loop
    exit when to_release = 0;
    select coalesce(-sum(l.amount), 0)::int into in_bucket from public.credit_ledger l
      where l.generation_job_id = job and l.kind = 'reserve' and l.bucket = b;
    take := least(in_bucket, to_release);
    if take > 0 then
      target := case when b = 'monthly' and period_over then 'bonus'::public.credit_bucket else b end;
      insert into public.credit_ledger (workspace_id, bucket, kind, amount, generation_job_id, reason)
      values (ws, target, 'release', take, job,
              case when target <> b then 'Période terminée : crédits mensuels rendus en bonus (EC-CRED-12)' end);
      to_release := to_release - take;
      total := total + take;
    end if;
  end loop;
  return total;
end $$;

-- ---------------------------------------------------------------------
-- F. Essai : un par compte (EC-PAY-13, TR-PAY-10)
-- ---------------------------------------------------------------------
-- Toute création d'abonnement (essai OU formule payée) consomme l'essai du propriétaire.
create or replace function private.mark_trial_used()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  update public.profiles p set trial_used = true
  where p.id = (select w.owner_id from public.workspaces w where w.id = new.workspace_id) and not p.trial_used;
  return null;
end $$;
create trigger t_subscriptions_trial_used after insert on public.subscriptions
  for each row execute function private.mark_trial_used();

-- Rattrapage : les abonnements existants ont déjà consommé l'essai de leur propriétaire.
update public.profiles p set trial_used = true
where not p.trial_used and exists (
  select 1 from public.workspaces w join public.subscriptions s on s.workspace_id = w.id where w.owner_id = p.id);

-- 'started' | 'already_running' | 'trial_already_used' | 'not_owner'. Verrou : ligne du profil du propriétaire (deux demandes
-- simultanées se suivent, la seconde voit l'abonnement de la première). Rejeu pendant l'essai : 'already_running', sans second effet.
create or replace function private.start_trial(p_workspace uuid, p_user uuid, p_at timestamptz)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid;
  v_used boolean;
  v_last record;
  t record;
  v_end timestamptz;
begin
  if p_workspace is null or p_user is null or p_at is null then
    raise exception 'Espace, utilisateur et date obligatoires' using errcode = '22023';
  end if;
  select w.owner_id into v_owner from public.workspaces w where w.id = p_workspace;
  if v_owner is null or v_owner <> p_user then
    return 'not_owner';
  end if;
  select p.trial_used into v_used from public.profiles p where p.id = v_owner for update;
  select sb.status as s_status, sb.period_end as s_end into v_last
    from public.subscriptions sb where sb.workspace_id = p_workspace order by sb.created_at desc, sb.id desc limit 1;
  if v_last.s_status = 'trialing' and v_last.s_end > p_at then
    return 'already_running';
  end if;
  if v_used or exists (select 1 from public.subscriptions sb where sb.workspace_id = p_workspace) then
    return 'trial_already_used';
  end if;
  select * into t from private.trial_settings();   -- erreur claire si le réglage manque : rien n'est écrit
  v_end := p_at + make_interval(hours => t.days * 24);
  insert into public.subscriptions (workspace_id, plan_code, status, period_start, period_end, trial_ends_at)
  values (p_workspace, 'starter', 'trialing', p_at, v_end, v_end);
  if t.visuals > 0 then
    insert into public.credit_ledger (workspace_id, bucket, kind, amount, period_end, reason)
    values (p_workspace, 'monthly', 'trial', t.visuals, v_end, 'Essai gratuit');
  end if;
  return 'started';
end $$;

-- ---------------------------------------------------------------------
-- G. Quota de campagnes (EC-CAMP-02) : une ligne par campagne et par période, pas un compteur
-- ---------------------------------------------------------------------
-- Volontairement SANS clé étrangère vers campaigns (et donc sans cascade) : supprimer une campagne ne rend pas le quota. Seule la
-- libération explicite (publication échouée) ou la suppression de l'espace retire la ligne.
create table private.campaign_quota_uses (
  campaign_id  uuid primary key,
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  period_start timestamptz not null,
  -- Âge de la place : repart de zéro à CHAQUE hold accordé (y compris « déjà retenue »). Heure du paramètre p_at, jamais now().
  held_at      timestamptz not null default now(),
  created_at   timestamptz not null default now()
);
create index campaign_quota_uses_period_idx on private.campaign_quota_uses (workspace_id, period_start);
alter table private.campaign_quota_uses enable row level security;   -- aucune politique : serveur uniquement
revoke all on private.campaign_quota_uses from public, anon, authenticated;
grant select, insert, update, delete on private.campaign_quota_uses to service_role;

-- Place ABANDONNÉE (UN SEUL endroit pour la règle et pour le délai de 15 minutes) : voir private.quota_use_abandoned ci-dessous.
create or replace function private.quota_use_abandoned(p_campaign uuid, p_workspace uuid, p_held_at timestamptz, p_at timestamptz)
returns boolean language sql stable security definer set search_path = '' as $$
  select p_held_at <= p_at - interval '15 minutes'
     and exists (select 1 from public.campaigns c
                 where c.id = p_campaign and c.workspace_id = p_workspace and c.quota_state in ('none', 'released'))
$$;

-- Place ABANDONNÉE : ligne dont la campagne existe dans l'espace avec quota_state 'none' ou 'released' et retenue depuis 15 minutes ou plus
-- (le hold a réussi mais le passage en 'held' ou la libération a échoué). Une campagne 'held' ou 'counted' n'est jamais abandonnée.
-- Retient une place pour la campagne dans la période en cours, sous le verrou de l'espace.
-- Avant de compter, efface les places abandonnées de l'espace.
-- Déjà retenue dans cette période : allowed sans second décompte. Retenue dans une période passée : déplacée si la limite le permet.
create or replace function private.hold_campaign_quota(p_workspace uuid, p_campaign uuid, p_at timestamptz)
returns table (allowed boolean, used int, quota_limit int, plan_code text, status public.subscription_status)
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
declare
  per record;
  v_used int;
  v_row_start timestamptz;
begin
  if p_workspace is null or p_campaign is null or p_at is null then
    raise exception 'Espace, campagne et date obligatoires' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_workspace::text, 0));
  -- Verrou de CLÉ sur la campagne, sous le verrou d'espace et AVANT de toucher une ligne du quota : une suppression en cours est attendue
  -- (puis la campagne est introuvable), une suppression ultérieure attend la fin de ce hold et son déclencheur voit alors la ligne.
  -- Ne bloque pas les UPDATE ordinaires de campaigns (qui ne prennent qu'un verrou « sans clé »).
  perform 1 from public.campaigns c where c.id = p_campaign and c.workspace_id = p_workspace for key share;
  if not found then
    raise exception 'Campagne introuvable dans cet espace' using errcode = 'P0002';
  end if;
  delete from private.campaign_quota_uses u
   where u.workspace_id = p_workspace and private.quota_use_abandoned(u.campaign_id, u.workspace_id, u.held_at, p_at);
  select * into per from private.billing_period(p_workspace, p_at);
  if per.period_start is null then
    return query select false, 0, 0, null::text, null::public.subscription_status;
    return;
  end if;
  select count(*)::int into v_used from private.campaign_quota_uses u
    where u.workspace_id = p_workspace and u.period_start = per.period_start;
  select u.period_start into v_row_start from private.campaign_quota_uses u
    where u.campaign_id = p_campaign and u.workspace_id = p_workspace;
  if v_row_start is not null and v_row_start = per.period_start then
    update private.campaign_quota_uses u set held_at = p_at where u.campaign_id = p_campaign;   -- l'âge repart de zéro
    return query select true, v_used, per.campaigns_limit, per.plan_code, per.status;
    return;
  end if;
  if v_used >= per.campaigns_limit then
    return query select false, v_used, per.campaigns_limit, per.plan_code, per.status;
    return;
  end if;
  if v_row_start is not null then
    update private.campaign_quota_uses u set period_start = per.period_start, held_at = p_at where u.campaign_id = p_campaign;
  else
    insert into private.campaign_quota_uses (campaign_id, workspace_id, period_start, held_at) values (p_campaign, p_workspace, per.period_start, p_at);
  end if;
  return query select true, v_used + 1, per.campaigns_limit, per.plan_code, per.status;
end $$;

-- Rend la place de cette campagne dans cet espace. Idempotent.
-- Garde (EC-CAMP-02) : deux clics simultanés sur la MÊME campagne partagent une seule ligne. A et B retiennent la place ; A passe en
-- « publishing » (quota_state 'held'), B perd le verrou optimiste puis appelle release : sans cette garde la ligne de A disparaîtrait
-- et la campagne serait publiée sans être comptée. Sous le verrou de l'espace, on n'efface donc RIEN tant que la campagne existe
-- dans cet espace avec quota_state 'held' ou 'counted'. La libération normale (failPublication) pose 'released' AVANT d'appeler
-- release : elle efface. Brouillon ('none'), 'released' ou campagne supprimée : effacement permis.
create or replace function private.release_campaign_quota(p_workspace uuid, p_campaign uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(hashtextextended(p_workspace::text, 0));
  if exists (select 1 from public.campaigns c
             where c.id = p_campaign and c.workspace_id = p_workspace and c.quota_state in ('held', 'counted')) then
    return;
  end if;
  delete from private.campaign_quota_uses u where u.campaign_id = p_campaign and u.workspace_id = p_workspace;
end $$;

-- Places retenues dans la période en cours (0 hors période), sans les places abandonnées.
create or replace function private.campaign_quota_used(p_workspace uuid, p_at timestamptz)
returns int language sql stable security definer set search_path = '' as $$
  select coalesce((select count(*)::int from private.campaign_quota_uses u, private.billing_period(p_workspace, p_at) per
                   where u.workspace_id = p_workspace and u.period_start = per.period_start
                     and not private.quota_use_abandoned(u.campaign_id, u.workspace_id, u.held_at, p_at)), 0)
$$;

-- Suppression d'une campagne 'none' ou 'released' : sa place part avec elle. 'held' ou 'counted' : la place RESTE prise (la campagne a été
-- ou est en cours de publication). Ordre des verrous :
--   déclencheur (suppression) : ligne de la campagne (verrou exclusif de la suppression), puis UNE ligne du quota (la sienne) ; pas de verrou d'espace.
--   hold : verrou d'espace, puis ligne de la campagne en FOR KEY SHARE (sa propre campagne, AVANT toute ligne du quota), puis lignes du quota
--          (dont celles d'autres campagnes : places abandonnées) ; ne verrouille jamais la ligne d'une AUTRE campagne (simple lecture).
--   release : verrou d'espace, puis une ligne du quota ; aucune ligne de campagne.
-- Aucun cycle : une transaction qui attend une ligne de campagne (hold attendant une suppression) ne tient encore aucune ligne du quota, et
-- le verrou d'espace qu'elle tient n'est demandé par aucune suppression ; le déclencheur n'attend qu'une ligne du quota tenue par un hold ou
-- un release, lesquels n'attendent jamais une ligne de campagne autre que la leur, déjà verrouillée en premier. Les UPDATE ordinaires de
-- campaigns (verrou « sans clé ») ne sont pas en conflit avec FOR KEY SHARE.
create or replace function private.drop_quota_of_deleted_campaign()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if old.quota_state in ('none', 'released') then
    delete from private.campaign_quota_uses u where u.campaign_id = old.id;
  end if;
  return null;
end $$;
create trigger t_campaigns_drop_quota after delete on public.campaigns
  for each row execute function private.drop_quota_of_deleted_campaign();
revoke all on function private.drop_quota_of_deleted_campaign() from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- H. Enrobages publics (PostgREST n'expose que public) : security invoker, service_role seulement
-- ---------------------------------------------------------------------
create or replace function public.workspace_billing_period(p_workspace uuid, p_at timestamptz)
returns table (plan_code text, status public.subscription_status, period_start timestamptz, period_end timestamptz, monthly_credits int, campaigns_limit int)
language sql stable security invoker set search_path = '' as $$ select * from private.billing_period(p_workspace, p_at) $$;
create or replace function public.settle_workspace_credits(p_workspace uuid, p_at timestamptz)
returns table (expired int, granted int)
language sql security invoker set search_path = '' as $$ select * from private.settle_credits(p_workspace, p_at) $$;
create or replace function public.workspaces_to_settle_credits(p_at timestamptz, p_limit int, p_after uuid default null)
returns setof uuid
language sql stable security invoker set search_path = '' as $$ select * from private.workspaces_to_settle_credits(p_at, p_limit, p_after) $$;
create or replace function public.start_trial(p_workspace uuid, p_user uuid, p_at timestamptz)
returns text language sql security invoker set search_path = '' as $$ select private.start_trial(p_workspace, p_user, p_at) $$;
create or replace function public.hold_campaign_quota(p_workspace uuid, p_campaign uuid, p_at timestamptz)
returns table (allowed boolean, used int, quota_limit int, plan_code text, status public.subscription_status)
language sql security invoker set search_path = '' as $$ select * from private.hold_campaign_quota(p_workspace, p_campaign, p_at) $$;
create or replace function public.release_campaign_quota(p_workspace uuid, p_campaign uuid)
returns void language sql security invoker set search_path = '' as $$ select private.release_campaign_quota(p_workspace, p_campaign) $$;
create or replace function public.campaign_quota_used(p_workspace uuid, p_at timestamptz)
returns int language sql stable security invoker set search_path = '' as $$ select private.campaign_quota_used(p_workspace, p_at) $$;
create or replace function public.billing_settings()
returns table (credit_price_xaf int, trial_campaigns int, trial_visuals int, trial_days int)
language sql stable security invoker set search_path = '' as $$ select * from private.billing_settings() $$;

-- ---------------------------------------------------------------------
-- I. Droits : ni public, ni anon, ni authenticated ; service_role seulement
-- ---------------------------------------------------------------------
do $$
declare
  f text;
begin
  foreach f in array array[
    'private.billing_month_start(timestamp, int)',
    'private.billing_month(timestamptz, timestamptz)',
    'private.trial_settings()',
    'private.billing_settings()',
    'private.billing_period(uuid, timestamptz)',
    'private.monthly_expiry_due(uuid, timestamptz)',
    'private.monthly_grant_due(uuid, timestamptz)',
    'private.settle_credits(uuid, timestamptz)',
    'private.workspaces_to_settle_credits(timestamptz, int, uuid)',
    'private.reserve_credits(uuid, int, uuid)',
    'private.release_credits(uuid, int)',
    'private.start_trial(uuid, uuid, timestamptz)',
    'private.hold_campaign_quota(uuid, uuid, timestamptz)',
    'private.release_campaign_quota(uuid, uuid)',
    'private.campaign_quota_used(uuid, timestamptz)',
    'private.quota_use_abandoned(uuid, uuid, timestamptz, timestamptz)',
    'public.workspace_billing_period(uuid, timestamptz)',
    'public.settle_workspace_credits(uuid, timestamptz)',
    'public.workspaces_to_settle_credits(timestamptz, int, uuid)',
    'public.start_trial(uuid, uuid, timestamptz)',
    'public.hold_campaign_quota(uuid, uuid, timestamptz)',
    'public.release_campaign_quota(uuid, uuid)',
    'public.campaign_quota_used(uuid, timestamptz)',
    'public.billing_settings()'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;
revoke all on function private.mark_trial_used() from public, anon, authenticated;

commit;
