-- =====================================================================
-- Pubeka — migration 0034 (S25) : paiement SasPay
-- Avant : payments n'avait ni adresse de session, ni garde « une seule session en attente », ni fonction de confirmation ; un client
-- lisait toutes les colonnes de ses paiements (dont raw_webhook) ; settle_credits ne savait expirer qu'UNE échéance mensuelle.
--  A. Colonnes utiles de payments (aucune formule programmée : rien ne se programme, aucun débit automatique).
--  B. UNE session en attente par espace et par objet (crédits | formule). `subscription` et `upgrade` forment UN objet : sinon le
--     client paierait deux formules.
--  C. private.saspay_webhooks : réception durable (signal), sans msisdn ni donnée personnelle, avec un état pour retraiter.
--  D. Fonctions de session : reserve_checkout, attach_checkout, fail_payment, expire_payment, payments_to_review, mark_payment_checked,
--     mark_payment_notified.
--  E. confirm_payment : TOUTE décision d'argent, en une transaction. Verrou d'espace (celui de 0033) PUIS ligne du paiement PUIS
--     abonnement ; rejouable sans second effet.
--  F. monthly_expiry_due remplacée : deux échéances mensuelles (crédits d'essai gardés jusqu'à la fin prévue de l'essai ET crédits
--     de la formule) ; le reste de 0033 est inchangé.
--  G. Droits : un client ne lit que les colonnes utiles de ses paiements.
-- Fonctions private.* en security definer, search_path vide ; enrobages public.* en security invoker ; service_role seulement.
-- L'heure est toujours un paramètre. Aucune ancienne migration n'est modifiée.
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- A. Colonnes de payments
-- ---------------------------------------------------------------------
alter table public.payments
  add column checkout_url         text check (checkout_url is null or char_length(checkout_url) <= 500),
  add column checkout_expires_at  timestamptz,
  add column from_plan_code       text references public.plans(code),   -- formule en cours au moment de la demande (montée, renouvellement)
  add column from_period_end      timestamptz,                          -- fin de la période en cours au moment de la demande
  add column debited_xaf          bigint check (debited_xaf is null or debited_xaf >= 0),   -- montant réellement débité (frais compris)
  add column fee_charge_mode      text check (fee_charge_mode in ('ADD_ON', 'DEDUCTED')),  -- mode de frais RELU chez SasPay
  add column review_reason        text check (char_length(review_reason) <= 300),          -- motif de la revue manuelle (interne)
  add column last_checked_at      timestamptz,                          -- dernière relecture chez SasPay
  add column receipt_sent_at      timestamptz,
  add column alert_sent_at        timestamptz,
  add column notice_attempted_at  timestamptz;                          -- dernier essai d'envoi du reçu ou de l'alerte (réussi ou non) : un message qui échoue toujours passe derrière les autres

-- Un paiement de crédits porte une quantité et pas de formule ; les autres portent une formule et pas de quantité.
alter table public.payments add constraint payments_object_chk check (
  (purpose = 'credits' and credits_qty is not null and plan_code is null)
  or (purpose <> 'credits' and plan_code is not null and credits_qty is null));

-- B. Une seule session EN ATTENTE par espace et par objet (EC-PAY-03).
create unique index payments_one_pending_per_object
  on public.payments (workspace_id, (case when purpose = 'credits' then 'credits' else 'plan' end))
  where status = 'pending';
create unique index payments_checkout_id_uq on public.payments (provider_checkout_id) where provider_checkout_id is not null;
create index payments_workspace_created_idx on public.payments (workspace_id, created_at desc);
create index payments_pending_idx on public.payments (created_at) where status = 'pending';

-- ---------------------------------------------------------------------
-- C. Réception durable des webhooks SasPay (signal seulement : l'activation passe par la relecture chez SasPay)
-- ---------------------------------------------------------------------
-- Aucun identifiant d'événement n'est documenté : la clé est l'empreinte SHA-256 du corps brut (un renvoi de SasPay a le même corps).
-- Jamais de msisdn ni de corps complet ici.
create table private.saspay_webhooks (
  id             uuid primary key default gen_random_uuid(),
  body_sha256    text not null unique check (body_sha256 ~ '^[0-9a-f]{64}$'),
  event          text not null check (char_length(event) between 1 and 80),
  transaction_id text check (char_length(transaction_id) <= 200),
  reference      text check (char_length(reference) <= 200),
  state          text not null default 'received' check (state in ('received', 'processed', 'failed')),
  attempts       int not null default 0 check (attempts >= 0),
  last_error     text check (char_length(last_error) <= 300),
  received_at    timestamptz not null default now(),
  processed_at   timestamptz
);
create index saspay_webhooks_todo_idx on private.saspay_webhooks (received_at, id) where state <> 'processed';
alter table private.saspay_webhooks enable row level security;   -- aucune politique : serveur uniquement
revoke all on private.saspay_webhooks from public, anon, authenticated;
grant select, insert, update on private.saspay_webhooks to service_role;

-- (id, state, is_new). Un renvoi du même corps rend la ligne existante : state 'processed' = rien à refaire.
create or replace function private.record_saspay_webhook(p_body_sha256 text, p_event text, p_at timestamptz, p_transaction_id text default null, p_reference text default null)
returns table (id uuid, state text, is_new boolean)
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
declare
  v_id uuid;
begin
  if p_body_sha256 is null or p_event is null or p_at is null then
    raise exception 'Empreinte, événement et date obligatoires' using errcode = '22023';
  end if;
  insert into private.saspay_webhooks (body_sha256, event, transaction_id, reference, received_at)
  values (p_body_sha256, p_event, p_transaction_id, p_reference, p_at)
  on conflict (body_sha256) do nothing
  returning private.saspay_webhooks.id into v_id;
  if v_id is not null then
    return query select v_id, 'received'::text, true;
  else
    return query select w.id, w.state, false from private.saspay_webhooks w where w.body_sha256 = p_body_sha256;
  end if;
end $$;

-- Clôt un traitement : p_ok = true → 'processed' ; sinon 'failed' avec la raison (à retraiter). Rend false si la ligne n'existe pas.
create or replace function private.finish_saspay_webhook(p_id uuid, p_ok boolean, p_at timestamptz, p_error text default null)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  n int;
begin
  if p_id is null or p_ok is null or p_at is null then
    raise exception 'Identifiant, résultat et date obligatoires' using errcode = '22023';
  end if;
  update private.saspay_webhooks w
     set attempts = w.attempts + 1,
         state = case when p_ok then 'processed' else 'failed' end,
         last_error = case when p_ok then null else left(coalesce(p_error, 'échec'), 300) end,
         processed_at = case when p_ok then p_at else w.processed_at end
   where w.id = p_id and w.state <> 'processed';
  get diagnostics n = row_count;
  return n = 1;
end $$;

-- Webhooks à retraiter (reçus ou échoués), reçus avant p_before, au plus p_limit. Les moins essayés d'abord : un webhook qui échoue toujours
-- (attempts augmente à chaque essai) passe derrière les autres et ne les prive jamais d'un tour.
create or replace function private.saspay_webhooks_to_retry(p_before timestamptz, p_limit int)
returns table (id uuid, event text, transaction_id text, reference text, attempts int)
language plpgsql stable security definer set search_path = '' as $$
begin
  if p_before is null or p_limit is null or p_limit < 1 or p_limit > 1000 then
    raise exception 'Date obligatoire et limite entre 1 et 1000' using errcode = '22023';
  end if;
  return query
    select w.id, w.event, w.transaction_id, w.reference, w.attempts
    from private.saspay_webhooks w
    where w.state <> 'processed' and w.received_at <= p_before
    order by w.attempts, w.received_at, w.id
    limit p_limit;
end $$;

-- ---------------------------------------------------------------------
-- D. Sessions de paiement
-- ---------------------------------------------------------------------
-- Demande de session, sous le verrou de l'espace. Le serveur ne décide d'aucun montant : il est recalculé ici (TR-SEC-05).
--   'created'  : nouvelle ligne pending (sans adresse : le serveur crée la session chez SasPay puis appelle attach_checkout)
--   'existing' : demande identique déjà connue (même clé, ou même objet en attente) : même ligne
--   'replace'  : une AUTRE demande est en attente (ou sa session a expiré) : payment_id = l'ancienne ; le serveur l'annule chez SasPay
--                (si SasPay répond « déjà payée », il relit au lieu de remplacer), appelle expire_payment, puis redemande
--   'refused'  : reason = workspace_not_found | key_conflict | invalid_plan | invalid_credits | amount_mismatch | period_in_progress | upgrade_period_too_long |
--                no_subscription | not_higher_plan
create or replace function private.reserve_checkout(
  p_workspace uuid, p_purpose public.payment_purpose, p_amount_xaf bigint, p_idempotency_key uuid, p_at timestamptz,
  p_plan_code text default null, p_credits_qty int default null)
returns table (outcome text, reason text, payment_id uuid, payment_status public.payment_status,
               checkout_id text, checkout_url text, checkout_expires_at timestamptz)
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
declare
  ex public.payments;
  s record;
  tgt record;
  cur record;
  v_in_progress boolean;
  v_expected bigint;
  v_price int;
  v_new uuid;
  v_month_end timestamptz;
  v_from_plan text;
  v_from_end timestamptz;
begin
  if p_workspace is null or p_purpose is null or p_amount_xaf is null or p_idempotency_key is null or p_at is null then
    raise exception 'Espace, objet, montant, clé et date obligatoires' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_workspace::text, 0));
  if not exists (select 1 from public.workspaces w where w.id = p_workspace) then
    return query select 'refused', 'workspace_not_found', null::uuid, null::public.payment_status, null::text, null::text, null::timestamptz;
    return;
  end if;

  -- Rejeu de la même clé : la même demande rend la même ligne, une autre demande est refusée.
  select * into ex from public.payments p where p.idempotency_key = p_idempotency_key;
  if found then
    if ex.workspace_id = p_workspace and ex.purpose = p_purpose and ex.plan_code is not distinct from p_plan_code
       and ex.credits_qty is not distinct from p_credits_qty and ex.amount_xaf = p_amount_xaf then
      return query select 'existing', null::text, ex.id, ex.status, ex.provider_checkout_id, ex.checkout_url, ex.checkout_expires_at;
    else
      return query select 'refused', 'key_conflict', null::uuid, null::public.payment_status, null::text, null::text, null::timestamptz;
    end if;
    return;
  end if;

  -- Même objet déjà en attente ?
  select * into ex from public.payments p
    where p.workspace_id = p_workspace and p.status = 'pending' and (p.purpose = 'credits') = (p_purpose = 'credits')
    for update;
  if found and ex.purpose = p_purpose and ex.plan_code is not distinct from p_plan_code
     and ex.credits_qty is not distinct from p_credits_qty and ex.amount_xaf = p_amount_xaf
     and (ex.checkout_expires_at is null or ex.checkout_expires_at > p_at) then
    return query select 'existing', null::text, ex.id, ex.status, ex.provider_checkout_id, ex.checkout_url, ex.checkout_expires_at;
    return;
  end if;

  -- Validation de la nouvelle demande (montant recalculé ici).
  select sb.id, sb.plan_code, sb.status, sb.period_start, sb.period_end into s
    from public.subscriptions sb where sb.workspace_id = p_workspace order by sb.created_at desc, sb.id desc limit 1;
  v_in_progress := s.id is not null and s.status in ('active', 'canceled') and s.period_start <= p_at and p_at < s.period_end;
  if v_in_progress then
    v_from_plan := s.plan_code;
    v_from_end := s.period_end;
  end if;

  if p_purpose = 'credits' then
    if p_plan_code is not null or p_credits_qty is null or p_credits_qty < 1 or p_credits_qty > 1000 then
      return query select 'refused', 'invalid_credits', null::uuid, null::public.payment_status, null::text, null::text, null::timestamptz;
      return;
    end if;
    select b.credit_price_xaf into v_price from private.billing_settings() b;
    v_expected := p_credits_qty::bigint * v_price;
    v_from_plan := null;
    v_from_end := null;
  else
    if p_credits_qty is not null or p_plan_code is null then
      return query select 'refused', 'invalid_plan', null::uuid, null::public.payment_status, null::text, null::text, null::timestamptz;
      return;
    end if;
    select pl.code, pl.price_xaf into tgt from public.plans pl where pl.code = p_plan_code and pl.active;
    if tgt.code is null then
      return query select 'refused', 'invalid_plan', null::uuid, null::public.payment_status, null::text, null::text, null::timestamptz;
      return;
    end if;
    if p_purpose = 'subscription' then
      -- Aucun paiement d'avance : pendant une période payée, aucune formule (la même comprise) ; on peut seulement monter.
      -- L'essai en cours n'est pas une période payée (v_in_progress ne le compte pas). Après la fin : toute formule.
      if v_in_progress then
        return query select 'refused', 'period_in_progress', null::uuid, null::public.payment_status, null::text, null::text, null::timestamptz;
        return;
      end if;
      v_expected := tgt.price_xaf;
    else
      if not v_in_progress then
        return query select 'refused', 'no_subscription', null::uuid, null::public.payment_status, null::text, null::text, null::timestamptz;
        return;
      end if;
      -- Protection : une fin au-delà du mois en cours (donnée ancienne, don de l'administration) vendrait plusieurs mois pour UNE différence.
      select mm.month_end into v_month_end from private.billing_month(s.period_start, p_at) mm;
      if s.period_end > v_month_end then
        return query select 'refused', 'upgrade_period_too_long', null::uuid, null::public.payment_status, null::text, null::text, null::timestamptz;
        return;
      end if;
      select pl.price_xaf into cur from public.plans pl where pl.code = s.plan_code;
      if tgt.price_xaf <= cur.price_xaf then
        return query select 'refused', 'not_higher_plan', null::uuid, null::public.payment_status, null::text, null::text, null::timestamptz;
        return;
      end if;
      v_expected := tgt.price_xaf - cur.price_xaf;
    end if;
  end if;
  if p_amount_xaf <> v_expected then
    return query select 'refused', 'amount_mismatch', null::uuid, null::public.payment_status, null::text, null::text, null::timestamptz;
    return;
  end if;

  if ex.id is not null then
    -- Une autre demande (ou une session expirée) occupe la place : elle est à remplacer, rien n'est écrit ici.
    return query select 'replace', null::text, ex.id, ex.status, ex.provider_checkout_id, ex.checkout_url, ex.checkout_expires_at;
    return;
  end if;

  insert into public.payments (workspace_id, purpose, plan_code, credits_qty, amount_xaf, idempotency_key, status, from_plan_code, from_period_end)
  values (p_workspace, p_purpose, p_plan_code, p_credits_qty, p_amount_xaf, p_idempotency_key, 'pending', v_from_plan, v_from_end)
  returning id into v_new;
  return query select 'created', null::text, v_new, 'pending'::public.payment_status, null::text, null::text, null::timestamptz;
end $$;

-- Attache l'identifiant et l'adresse de la session SasPay à la demande encore en attente. false si la ligne n'est plus en attente ou
-- porte déjà une autre session ; true aussi pour un rejeu identique.
create or replace function private.attach_checkout(p_payment uuid, p_checkout_id text, p_checkout_url text, p_expires_at timestamptz default null)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  n int;
begin
  if p_payment is null or p_checkout_id is null or p_checkout_url is null or char_length(p_checkout_id) not between 1 and 200 then
    raise exception 'Paiement, identifiant et adresse de session obligatoires' using errcode = '22023';
  end if;
  update public.payments p
     set provider_checkout_id = p_checkout_id, checkout_url = p_checkout_url, checkout_expires_at = p_expires_at
   where p.id = p_payment and p.status = 'pending' and (p.provider_checkout_id is null or p.provider_checkout_id = p_checkout_id);
  get diagnostics n = row_count;
  return n = 1;
end $$;

-- pending → failed / expired. Un paiement failed ou expired peut encore être confirmé si l'argent arrive (jamais perdu en silence).
-- true si la ligne a changé.
create or replace function private.fail_payment(p_payment uuid, p_at timestamptz)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  n int;
begin
  if p_payment is null or p_at is null then
    raise exception 'Paiement et date obligatoires' using errcode = '22023';
  end if;
  update public.payments p set status = 'failed', last_checked_at = p_at where p.id = p_payment and p.status = 'pending';
  get diagnostics n = row_count;
  return n = 1;
end $$;

create or replace function private.expire_payment(p_payment uuid, p_at timestamptz)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  n int;
begin
  if p_payment is null or p_at is null then
    raise exception 'Paiement et date obligatoires' using errcode = '22023';
  end if;
  update public.payments p set status = 'expired', last_checked_at = p_at where p.id = p_payment and p.status = 'pending';
  get diagnostics n = row_count;
  return n = 1;
end $$;

-- Paiements en attente à relire chez SasPay : créés et non relus depuis p_before. Jamais relus d'abord, puis les relus il y a le plus
-- longtemps : une ligne relue (en échec ou non, le serveur la marque) passe derrière toutes les autres, aucune n'est affamée par un lot borné.
-- Une ligne sans provider_checkout_id (le serveur a planté avant attach_checkout) en fait partie : le serveur l'expire.
create or replace function private.payments_to_review(p_before timestamptz, p_limit int)
returns table (id uuid, workspace_id uuid, provider_checkout_id text, checkout_expires_at timestamptz, created_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  if p_before is null or p_limit is null or p_limit < 1 or p_limit > 1000 then
    raise exception 'Date obligatoire et limite entre 1 et 1000' using errcode = '22023';
  end if;
  return query
    select p.id, p.workspace_id, p.provider_checkout_id, p.checkout_expires_at, p.created_at
    from public.payments p
    where p.status = 'pending' and p.created_at <= p_before and (p.last_checked_at is null or p.last_checked_at <= p_before)
    order by p.last_checked_at nulls first, p.created_at, p.id
    limit p_limit;
end $$;

create or replace function private.mark_payment_checked(p_payment uuid, p_at timestamptz)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  n int;
begin
  if p_payment is null or p_at is null then
    raise exception 'Paiement et date obligatoires' using errcode = '22023';
  end if;
  update public.payments p set last_checked_at = p_at where p.id = p_payment;
  get diagnostics n = row_count;
  return n = 1;
end $$;

-- 'receipt' | 'alert' : true seulement la PREMIÈRE fois (qui a le droit d'envoyer), false ensuite.
create or replace function private.mark_payment_notified(p_payment uuid, p_kind text, p_at timestamptz)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  n int;
begin
  if p_payment is null or p_at is null or p_kind is null or p_kind not in ('receipt', 'alert') then
    raise exception 'Paiement, nature (receipt | alert) et date obligatoires' using errcode = '22023';
  end if;
  if p_kind = 'receipt' then
    update public.payments p set receipt_sent_at = p_at where p.id = p_payment and p.receipt_sent_at is null;
  else
    update public.payments p set alert_sent_at = p_at where p.id = p_payment and p.alert_sent_at is null;
  end if;
  get diagnostics n = row_count;
  return n = 1;
end $$;

-- ---------------------------------------------------------------------
-- F. Deux échéances mensuelles (essai gardé + formule) : remplace private.monthly_expiry_due de 0033, même signature
-- ---------------------------------------------------------------------
-- Avant : on n'expirait qu'à la dernière échéance de toutes (max) : des crédits d'essai gardés jusqu'à la fin du mois payé auraient
-- vécu trop longtemps. Maintenant : après une échéance échue, ce qui dépasse les crédits encore valables (lignes grant_monthly/trial
-- dont l'échéance est dans le futur) expire. Consommation supposée dans l'ordre des échéances (les plus anciennes d'abord), c'est
-- la lecture la plus favorable au client. Sans autre échéance à venir, le comportement est celui de 0033.
create or replace function private.monthly_expiry_due(p_workspace uuid, p_at timestamptz)
returns table (balance int, due_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select (b.balance - v.valid_later)::int, d.due_at
  from (select coalesce(sum(l.amount), 0) as balance
        from public.credit_ledger l where l.workspace_id = p_workspace and l.bucket = 'monthly') b,
       (select coalesce(sum(l.amount), 0) as valid_later
        from public.credit_ledger l
        where l.workspace_id = p_workspace and l.bucket = 'monthly' and l.kind in ('grant_monthly', 'trial') and l.period_end > p_at) v,
       (select max(l.period_end) as due_at
        from public.credit_ledger l
        where l.workspace_id = p_workspace and l.bucket = 'monthly' and l.kind in ('grant_monthly', 'trial') and l.period_end <= p_at) d
  where d.due_at is not null and b.balance - v.valid_later > 0
$$;

-- ---------------------------------------------------------------------
-- E. Confirmation : la SEULE fonction qui décide d'une activation ou d'un crédit
-- ---------------------------------------------------------------------
-- Entrées : ce que le serveur a RELU chez SasPay (verify) : jamais le corps d'un webhook.
-- Sortie : outcome = 'applied' | 'already_succeeded' | 'manual' | 'not_found' ; changed = la ligne vient de changer (premier passage) ;
--   reason (si manual) = workspace_missing | currency_mismatch | amount_mismatch | debited_invalid | transaction_mismatch |
--   transaction_already_used | period_in_progress | upgrade_period_too_long | upgrade_without_subscription | upgrade_after_period_end | upgrade_stale |
--   upgrade_not_higher ;
--   effect = 'subscribed' | 'upgraded' | 'credits_purchased' | 'none'.
-- Rejouable : un paiement déjà réussi ne produit aucun effet. Possible depuis pending, expired et failed.
-- Règles (décisions de la personne, 27/12/2026) :
--   sans abonnement en cours (aucun, essai, fin, délai de grâce) : nouvelle ligne, le mois commence à p_at (jour du paiement) ;
--     les crédits d'essai restent jusqu'à la fin prévue de l'essai (voir monthly_expiry_due) ;
--   période payée en cours (n'importe quelle formule) : manual, rien n'est écrasé ni repoussé (aucun paiement d'avance, décision du 27/12/2026) ;
--   montée : seulement en cours, formule de départ et period_end inchangées ; settle d'abord, puis formule, puis la différence de crédits
--     (jamais une remise au total) ; period_end inchangée ; sinon manual (après la fin : rien n'est activé).
create or replace function private.confirm_payment(
  p_payment uuid, p_transaction_id text, p_requested_amount numeric, p_currency text,
  p_debited_amount numeric, p_at timestamptz, p_fee_mode text default null, p_method text default null)
returns table (outcome text, changed boolean, reason text, workspace_id uuid, payment_status public.payment_status, effect text,
               plan_code text, period_start timestamptz, period_end timestamptz, credits_added int)
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
declare
  v_ws uuid;
  pay public.payments;
  s record;
  cur record;
  tgt record;
  m record;
  v_reason text;
  v_effect text := 'none';
  v_plan text;
  v_start timestamptz;
  v_end timestamptz;
  v_credits int := 0;
  v_debited bigint;
  v_in_progress boolean;
  v_month_end timestamptz;
begin
  if p_payment is null or p_transaction_id is null or char_length(p_transaction_id) not between 1 and 200
     or p_requested_amount is null or p_currency is null or p_debited_amount is null or p_at is null
     or (p_fee_mode is not null and p_fee_mode not in ('ADD_ON', 'DEDUCTED')) or (p_method is not null and char_length(p_method) > 40) then
    raise exception 'Paiement, transaction, montants, devise et date obligatoires' using errcode = '22023';
  end if;
  select p.workspace_id into v_ws from public.payments p where p.id = p_payment;
  if v_ws is null then
    return query select 'not_found', false, null::text, null::uuid, null::public.payment_status, 'none', null::text,
                        null::timestamptz, null::timestamptz, 0;
    return;
  end if;
  -- Ordre des verrous : espace, puis ligne du paiement, puis abonnements.
  perform pg_advisory_xact_lock(hashtextextended(v_ws::text, 0));
  select * into pay from public.payments p where p.id = p_payment for update;
  if pay.status = 'succeeded' then
    return query select 'already_succeeded', false, null::text, v_ws, pay.status, 'none', null::text, null::timestamptz, null::timestamptz, 0;
    return;
  end if;
  if pay.status = 'manual' then
    return query select 'manual', false, split_part(pay.review_reason, ':', 1), v_ws, pay.status, 'none', null::text,
                        null::timestamptz, null::timestamptz, 0;
    return;
  end if;

  v_debited := case when p_debited_amount = trunc(p_debited_amount) and p_debited_amount >= 0 then p_debited_amount::bigint end;


  -- 1. Décision : tout ce qui peut mettre le paiement en revue manuelle, AVANT d'écrire quoi que ce soit.
  select sb.id, sb.plan_code, sb.status, sb.period_start, sb.period_end into s
    from public.subscriptions sb where sb.workspace_id = v_ws order by sb.created_at desc, sb.id desc limit 1;
  v_in_progress := s.id is not null and s.status in ('active', 'canceled') and s.period_start <= p_at and p_at < s.period_end;
  select pl.price_xaf, pl.monthly_credits into cur from public.plans pl where pl.code = s.plan_code;   -- formule de départ (null sans abonnement)
  select pl.price_xaf, pl.monthly_credits into tgt from public.plans pl where pl.code = pay.plan_code;  -- formule payée

  select mm.month_end into v_month_end from private.billing_month(s.period_start, p_at) mm;   -- fin du mois en cours (null sans abonnement)

  v_reason := case
    when not exists (select 1 from public.workspaces w where w.id = v_ws) then 'workspace_missing'
    when upper(p_currency) <> 'XAF' then 'currency_mismatch: devise relue ' || left(p_currency, 10)
    when p_requested_amount <> pay.amount_xaf then 'amount_mismatch: attendu ' || pay.amount_xaf || ', relu ' || p_requested_amount
    when v_debited is null or v_debited < pay.amount_xaf then 'debited_invalid: débité ' || p_debited_amount
    when pay.provider_payment_id is not null and pay.provider_payment_id <> p_transaction_id then 'transaction_mismatch'
    when exists (select 1 from public.payments o where o.provider_payment_id = p_transaction_id and o.id <> pay.id) then 'transaction_already_used'
    when pay.purpose = 'subscription' and v_in_progress
      then 'period_in_progress: en cours ' || s.plan_code || ' jusqu''au ' || to_char(s.period_end at time zone 'UTC', 'YYYY-MM-DD')
    when pay.purpose = 'upgrade' and not v_in_progress and s.id is not null and p_at >= s.period_end then 'upgrade_after_period_end'
    when pay.purpose = 'upgrade' and not v_in_progress then 'upgrade_without_subscription'
    when pay.purpose = 'upgrade' and (s.plan_code is distinct from pay.from_plan_code or s.period_end is distinct from pay.from_period_end)
      then 'upgrade_stale: formule ou fin de période changées depuis la demande'
    when pay.purpose = 'upgrade' and s.period_end > v_month_end then 'upgrade_period_too_long'
    when pay.purpose = 'upgrade' and tgt.price_xaf <= cur.price_xaf then 'upgrade_not_higher'
    when pay.purpose = 'upgrade' and pay.amount_xaf <> tgt.price_xaf - cur.price_xaf
      then 'amount_mismatch: différence attendue ' || (tgt.price_xaf - cur.price_xaf) || ', demandée ' || pay.amount_xaf
  end;

  -- 2. Revue manuelle : l'argent est reçu, il est tracé, rien n'est activé (EC-PAY-04, EC-PAY-05).
  if v_reason is null then
    begin
      update public.payments p
         set provider_payment_id = p_transaction_id, status = 'succeeded', paid_at = p_at, method = p_method,
             debited_xaf = v_debited, fees_xaf = v_debited - pay.amount_xaf, fee_charge_mode = p_fee_mode, review_reason = null
       where p.id = pay.id;   -- la transaction est réclamée AVANT tout effet : l'unicité (autre espace, même instant) est tranchée ici
    exception when unique_violation then
      v_reason := 'transaction_already_used';
    end;
  end if;
  if v_reason is not null then
    begin
      update public.payments p
         set status = 'manual', paid_at = p_at, method = p_method, review_reason = left(v_reason, 300),
             provider_payment_id = case when v_reason like 'transaction_%' then p.provider_payment_id else p_transaction_id end,
             debited_xaf = v_debited, fee_charge_mode = p_fee_mode,
             fees_xaf = case when v_debited >= pay.amount_xaf then v_debited - pay.amount_xaf else 0 end
       where p.id = pay.id;
    exception when unique_violation then
      update public.payments p
         set status = 'manual', paid_at = p_at, method = p_method, review_reason = left(v_reason, 300),
             debited_xaf = v_debited, fee_charge_mode = p_fee_mode,
             fees_xaf = case when v_debited >= pay.amount_xaf then v_debited - pay.amount_xaf else 0 end
       where p.id = pay.id;
    end;
    return query select 'manual', true, split_part(v_reason, ':', 1), v_ws, 'manual'::public.payment_status, 'none', null::text,
                        null::timestamptz, null::timestamptz, 0;
    return;
  end if;

  -- 3. Effets (la ligne du paiement est déjà « succeeded » dans cette transaction : une erreur ci-dessous défait tout).
  if pay.purpose = 'credits' then
    insert into public.credit_ledger (workspace_id, bucket, kind, amount, payment_id)
    values (v_ws, 'purchased', 'purchase', pay.credits_qty, pay.id);
    v_effect := 'credits_purchased';
    v_credits := pay.credits_qty;

  elsif pay.purpose = 'subscription' then
    -- aucune période payée en cours (décidé plus haut : aucun, essai, fin, délai de grâce) : le mois commence le jour du paiement, quelle que soit la formule
    v_start := p_at;
    v_end := private.billing_month_start(p_at at time zone 'UTC', 1) at time zone 'UTC';
    insert into public.subscriptions (workspace_id, plan_code, status, period_start, period_end)
    values (v_ws, pay.plan_code, 'active', v_start, v_end);
    v_effect := 'subscribed';
    v_plan := pay.plan_code;
    perform private.settle_credits(v_ws, p_at);   -- attribue le premier mois ; les crédits d'essai gardent leur échéance

  else   -- upgrade
    perform private.settle_credits(v_ws, p_at);   -- AVANT : sinon la garde « mois déjà attribué » priverait la formule de ses crédits de base
    update public.subscriptions sb set plan_code = pay.plan_code, status = 'active', grace_until = null where sb.id = s.id;
    select mm.month_end into v_month_end from private.billing_month(s.period_start, p_at) mm;
    v_credits := greatest(tgt.monthly_credits - cur.monthly_credits, 0);
    if v_credits > 0 then
      insert into public.credit_ledger (workspace_id, bucket, kind, amount, period_end, payment_id, reason)
      values (v_ws, 'monthly', 'grant_monthly', v_credits, v_month_end, pay.id,
              'Montée de formule : différence de crédits (' || s.plan_code || ' vers ' || pay.plan_code || ')');
    end if;
    v_effect := 'upgraded';
    v_plan := pay.plan_code;
    v_start := s.period_start;
    v_end := s.period_end;
  end if;

  return query select 'applied', true, null::text, v_ws, 'succeeded'::public.payment_status, v_effect, v_plan, v_start, v_end, v_credits;
end $$;

-- ---------------------------------------------------------------------
-- Enrobages publics (PostgREST n'expose que public) : security invoker, service_role seulement
-- ---------------------------------------------------------------------
create or replace function public.reserve_checkout(p_workspace uuid, p_purpose public.payment_purpose, p_amount_xaf bigint,
  p_idempotency_key uuid, p_at timestamptz, p_plan_code text default null, p_credits_qty int default null)
returns table (outcome text, reason text, payment_id uuid, payment_status public.payment_status, checkout_id text, checkout_url text, checkout_expires_at timestamptz)
language sql security invoker set search_path = '' as $$
  select * from private.reserve_checkout(p_workspace, p_purpose, p_amount_xaf, p_idempotency_key, p_at, p_plan_code, p_credits_qty) $$;
create or replace function public.attach_checkout(p_payment uuid, p_checkout_id text, p_checkout_url text, p_expires_at timestamptz default null)
returns boolean language sql security invoker set search_path = '' as $$ select private.attach_checkout(p_payment, p_checkout_id, p_checkout_url, p_expires_at) $$;
create or replace function public.fail_payment(p_payment uuid, p_at timestamptz)
returns boolean language sql security invoker set search_path = '' as $$ select private.fail_payment(p_payment, p_at) $$;
create or replace function public.expire_payment(p_payment uuid, p_at timestamptz)
returns boolean language sql security invoker set search_path = '' as $$ select private.expire_payment(p_payment, p_at) $$;
create or replace function public.payments_to_review(p_before timestamptz, p_limit int)
returns table (id uuid, workspace_id uuid, provider_checkout_id text, checkout_expires_at timestamptz, created_at timestamptz)
language sql stable security invoker set search_path = '' as $$ select * from private.payments_to_review(p_before, p_limit) $$;
create or replace function public.mark_payment_checked(p_payment uuid, p_at timestamptz)
returns boolean language sql security invoker set search_path = '' as $$ select private.mark_payment_checked(p_payment, p_at) $$;
create or replace function public.mark_payment_notified(p_payment uuid, p_kind text, p_at timestamptz)
returns boolean language sql security invoker set search_path = '' as $$ select private.mark_payment_notified(p_payment, p_kind, p_at) $$;
create or replace function public.confirm_payment(p_payment uuid, p_transaction_id text, p_requested_amount numeric, p_currency text,
  p_debited_amount numeric, p_at timestamptz, p_fee_mode text default null, p_method text default null)
returns table (outcome text, changed boolean, reason text, workspace_id uuid, payment_status public.payment_status, effect text,
               plan_code text, period_start timestamptz, period_end timestamptz, credits_added int)
language sql security invoker set search_path = '' as $$
  select * from private.confirm_payment(p_payment, p_transaction_id, p_requested_amount, p_currency, p_debited_amount, p_at, p_fee_mode, p_method) $$;
create or replace function public.record_saspay_webhook(p_body_sha256 text, p_event text, p_at timestamptz, p_transaction_id text default null, p_reference text default null)
returns table (id uuid, state text, is_new boolean)
language sql security invoker set search_path = '' as $$ select * from private.record_saspay_webhook(p_body_sha256, p_event, p_at, p_transaction_id, p_reference) $$;
create or replace function public.finish_saspay_webhook(p_id uuid, p_ok boolean, p_at timestamptz, p_error text default null)
returns boolean language sql security invoker set search_path = '' as $$ select private.finish_saspay_webhook(p_id, p_ok, p_at, p_error) $$;
create or replace function public.saspay_webhooks_to_retry(p_before timestamptz, p_limit int)
returns table (id uuid, event text, transaction_id text, reference text, attempts int)
language sql stable security invoker set search_path = '' as $$ select * from private.saspay_webhooks_to_retry(p_before, p_limit) $$;

-- ---------------------------------------------------------------------
-- G. Droits
-- ---------------------------------------------------------------------
do $$
declare
  f text;
begin
  foreach f in array array[
    'private.record_saspay_webhook(text, text, timestamptz, text, text)',
    'private.finish_saspay_webhook(uuid, boolean, timestamptz, text)',
    'private.saspay_webhooks_to_retry(timestamptz, int)',
    'private.reserve_checkout(uuid, public.payment_purpose, bigint, uuid, timestamptz, text, int)',
    'private.attach_checkout(uuid, text, text, timestamptz)',
    'private.fail_payment(uuid, timestamptz)',
    'private.expire_payment(uuid, timestamptz)',
    'private.payments_to_review(timestamptz, int)',
    'private.mark_payment_checked(uuid, timestamptz)',
    'private.mark_payment_notified(uuid, text, timestamptz)',
    'private.monthly_expiry_due(uuid, timestamptz)',
    'private.confirm_payment(uuid, text, numeric, text, numeric, timestamptz, text, text)',
    'public.reserve_checkout(uuid, public.payment_purpose, bigint, uuid, timestamptz, text, int)',
    'public.attach_checkout(uuid, text, text, timestamptz)',
    'public.fail_payment(uuid, timestamptz)',
    'public.expire_payment(uuid, timestamptz)',
    'public.payments_to_review(timestamptz, int)',
    'public.mark_payment_checked(uuid, timestamptz)',
    'public.mark_payment_notified(uuid, text, timestamptz)',
    'public.confirm_payment(uuid, text, numeric, text, numeric, timestamptz, text, text)',
    'public.record_saspay_webhook(text, text, timestamptz, text, text)',
    'public.finish_saspay_webhook(uuid, boolean, timestamptz, text)',
    'public.saspay_webhooks_to_retry(timestamptz, int)'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;

-- Un client (propriétaire de l'espace) ne lit que les colonnes utiles de SES paiements (la politique pay_read de 0001 reste) :
-- jamais raw_webhook, les identifiants du fournisseur, la clé d'idempotence, le motif interne de revue ni les dates d'envoi.
revoke select on public.payments from authenticated;
grant select (id, workspace_id, purpose, plan_code, credits_qty, amount_xaf, fees_xaf, debited_xaf, method, status, paid_at,
              checkout_expires_at, created_at) on public.payments to authenticated;

commit;
