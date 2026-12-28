-- =====================================================================
-- Pubeka — migration 0035 : le client choisit les Pages et les membres qu'il garde quand sa nouvelle formule en permet moins
-- Décisions de la personne (28/12/2026) : le client choisit, jamais Pubeka ; le choix se fait AVANT de payer ; il peut ensuite changer
-- de Page quand il veut (jamais plus que la formule n'en permet) ; les publicités des Pages non gardées sont mises en pause par le code
-- (étape suivante, pas ici) ; le propriétaire choisit qui reste dans l'équipe.
--  A. payments : le choix (keep_page_ids, keep_member_ids), écrit à la création de la session ; le résultat appliqué (pages_outcome,
--     members_outcome, deactivated_page_ids, removed_member_ids) pour qu'un rejeu rende la même réponse. Aucune n'est lisible ni
--     modifiable par le navigateur (le grant de colonnes de 0034 ne les contient pas).
--  B. private.replace_active_pages : remplace d'un coup la liste des Pages actives, atomique sous le verrou de la ligne de l'espace.
--  C. reserve_checkout (nouveaux paramètres de choix, refus invalid_pages / invalid_members) et confirm_payment (applique le choix dans
--     la même transaction, 4 colonnes de résultat en plus) : remplacées. Les anciennes signatures sont supprimées (pas de surcharge).
--  D. Limite de membres tenue par la base : un déclencheur refuse l'ajout d'un membre au-delà de la formule de l'espace (une invitation
--     acceptée après une baisse ne peut pas la dépasser, même si deux acceptations arrivent ensemble).
-- Ordre des verrous : verrou d'espace (advisory) puis ligne du paiement puis ligne de l'espace (workspaces) ; le déclencheur et
-- replace_active_pages ne prennent que la ligne de l'espace : aucun cycle. Aucune ancienne migration n'est modifiée.
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- A. Colonnes de payments
-- ---------------------------------------------------------------------
alter table public.payments
  add column keep_page_ids        uuid[],   -- Pages gardées choisies par le client (null = aucun choix) ; triées, sans doublon
  add column keep_member_ids      uuid[],   -- membres gardés choisis par le client (null = aucun choix ; vide = seul le propriétaire)
  add column pages_outcome        text check (pages_outcome in ('not_needed', 'applied', 'choice_missing')),
  add column members_outcome      text check (members_outcome in ('not_needed', 'applied', 'choice_missing')),
  add column deactivated_page_ids uuid[],
  add column removed_member_ids   uuid[];

-- ---------------------------------------------------------------------
-- B. Remplacer la liste des Pages actives d'un espace
-- ---------------------------------------------------------------------
-- Rend les Pages qui viennent d'être désactivées. Erreurs : espace ou Page inconnue (P0002, rien ne change), liste au-dessus du maximum
-- (22023, rien ne change), arguments nuls (22023). Les Pages listées deviennent actives, toutes les autres de l'espace inactives.
-- Le verrou « une campagne a été lancée avec cette Page » de set_page_active ne s'applique pas ici : le client change de Page quand il veut.
create or replace function private.replace_active_pages(ws uuid, p_page_ids uuid[], p_max_pages int)
returns table (deactivated_page_id uuid)
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
declare
  v_ids uuid[];
begin
  if ws is null or p_page_ids is null or p_max_pages is null or p_max_pages < 1 then
    raise exception 'Espace, liste de Pages et maximum (au moins 1) obligatoires' using errcode = '22023';
  end if;
  perform 1 from public.workspaces w where w.id = ws for update;
  if not found then raise exception 'Espace introuvable' using errcode = 'P0002'; end if;
  select coalesce(array_agg(distinct x), '{}') into v_ids from unnest(p_page_ids) x where x is not null;
  if cardinality(v_ids) > p_max_pages then
    raise exception 'Trop de Pages : % demandées, % permises', cardinality(v_ids), p_max_pages using errcode = '22023';
  end if;
  if (select count(*) from public.pages p where p.workspace_id = ws and p.id = any(v_ids)) <> cardinality(v_ids) then
    raise exception 'Page introuvable' using errcode = 'P0002';
  end if;
  return query
    with off as (
      update public.pages p set active = false where p.workspace_id = ws and p.active and p.id <> all(v_ids) returning p.id
    ), on_ as (
      update public.pages p set active = true where p.workspace_id = ws and not p.active and p.id = any(v_ids) returning p.id
    )
    select off.id from off where (select count(*) from on_) >= 0;
end $$;

create or replace function public.replace_active_pages(ws uuid, p_page_ids uuid[], p_max_pages int)
returns table (deactivated_page_id uuid) language sql security invoker set search_path = '' as $$
  select * from private.replace_active_pages(ws, p_page_ids, p_max_pages) $$;

-- ---------------------------------------------------------------------
-- C. reserve_checkout et confirm_payment : remplacées
-- ---------------------------------------------------------------------
drop function public.reserve_checkout(uuid, public.payment_purpose, bigint, uuid, timestamptz, text, int);
drop function private.reserve_checkout(uuid, public.payment_purpose, bigint, uuid, timestamptz, text, int);
drop function public.confirm_payment(uuid, text, numeric, text, numeric, timestamptz, text, text);
drop function private.confirm_payment(uuid, text, numeric, text, numeric, timestamptz, text, text);

-- Nouveaux paramètres : p_keep_pages, p_keep_members (choix du client, jamais décidé par le serveur). Nouveaux refus : invalid_pages
-- (liste vide, Page d'un autre espace ou inconnue, plus de Pages que la formule visée, autre objet qu'une formule demandée) et
-- invalid_members (non-membre, plus que la formule visée propriétaire compris, autre objet qu'une formule demandée).
create function private.reserve_checkout(
  p_workspace uuid, p_purpose public.payment_purpose, p_amount_xaf bigint, p_idempotency_key uuid, p_at timestamptz,
  p_plan_code text default null, p_credits_qty int default null,
  p_keep_pages uuid[] default null, p_keep_members uuid[] default null)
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
  v_pages uuid[];
  v_members uuid[];
  v_owner uuid;
begin
  if p_workspace is null or p_purpose is null or p_amount_xaf is null or p_idempotency_key is null or p_at is null then
    raise exception 'Espace, objet, montant, clé et date obligatoires' using errcode = '22023';
  end if;
  -- Les choix sont rangés (triés, sans doublon ni nul) : deux demandes identiques ont le même choix. null = aucun choix.
  v_pages := case when p_keep_pages is null then null
                  else coalesce((select array_agg(distinct x order by x) from unnest(p_keep_pages) x where x is not null), '{}') end;
  v_members := case when p_keep_members is null then null
                    else coalesce((select array_agg(distinct x order by x) from unnest(p_keep_members) x where x is not null), '{}') end;
  perform pg_advisory_xact_lock(hashtextextended(p_workspace::text, 0));
  if not exists (select 1 from public.workspaces w where w.id = p_workspace) then
    return query select 'refused', 'workspace_not_found', null::uuid, null::public.payment_status, null::text, null::text, null::timestamptz;
    return;
  end if;

  -- Rejeu de la même clé : la même demande rend la même ligne, une autre demande est refusée.
  select * into ex from public.payments p where p.idempotency_key = p_idempotency_key;
  if found then
    if ex.workspace_id = p_workspace and ex.purpose = p_purpose and ex.plan_code is not distinct from p_plan_code
       and ex.credits_qty is not distinct from p_credits_qty and ex.amount_xaf = p_amount_xaf
       and ex.keep_page_ids is not distinct from v_pages and ex.keep_member_ids is not distinct from v_members then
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
     and ex.keep_page_ids is not distinct from v_pages and ex.keep_member_ids is not distinct from v_members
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
    select pl.code, pl.price_xaf, pl.max_pages, pl.max_members into tgt from public.plans pl where pl.code = p_plan_code and pl.active;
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
  -- Choix du client : seulement pour une formule demandée (jamais pour des crédits ni une montée), dans les limites de la formule visée.
  if v_pages is not null then
    if p_purpose <> 'subscription' then
      return query select 'refused', 'invalid_pages', null::uuid, null::public.payment_status, null::text, null::text, null::timestamptz;
      return;
    end if;
    if cardinality(v_pages) = 0 or cardinality(v_pages) > tgt.max_pages
       or (select count(*) from public.pages g where g.workspace_id = p_workspace and g.id = any(v_pages)) <> cardinality(v_pages) then
      return query select 'refused', 'invalid_pages', null::uuid, null::public.payment_status, null::text, null::text, null::timestamptz;
      return;
    end if;
  end if;
  if v_members is not null then
    if p_purpose <> 'subscription' then
      return query select 'refused', 'invalid_members', null::uuid, null::public.payment_status, null::text, null::text, null::timestamptz;
      return;
    end if;
    select w.owner_id into v_owner from public.workspaces w where w.id = p_workspace;
    -- Le propriétaire reste toujours et compte dans la limite, même absent du choix.
    if (select count(*) from public.workspace_members m where m.workspace_id = p_workspace and m.profile_id = any(v_members)) <> cardinality(v_members)
       or cardinality(array(select distinct y from unnest(v_members || v_owner) y)) > tgt.max_members then
      return query select 'refused', 'invalid_members', null::uuid, null::public.payment_status, null::text, null::text, null::timestamptz;
      return;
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

  insert into public.payments (workspace_id, purpose, plan_code, credits_qty, amount_xaf, idempotency_key, status, from_plan_code, from_period_end,
                               keep_page_ids, keep_member_ids)
  values (p_workspace, p_purpose, p_plan_code, p_credits_qty, p_amount_xaf, p_idempotency_key, 'pending', v_from_plan, v_from_end,
          v_pages, v_members)
  returning id into v_new;
  return query select 'created', null::text, v_new, 'pending'::public.payment_status, null::text, null::text, null::timestamptz;
end $$;

-- Application du choix à la confirmation : seulement pour une formule demandée (subscription), seulement si l'espace dépasse la limite de
-- la formule PAYÉE ; une montée, des crédits ou une revue manuelle ne touchent à aucune Page ni aucun membre.
-- Colonnes ajoutées au résultat : pages_status / members_status = not_needed | applied | choice_missing ;
-- pages_deactivated = Pages désactivées (le code met leurs publicités en pause) ; members_removed = membres retirés (le code les prévient).
-- Un rejeu rend les mêmes valeurs, sans rien refaire.
create function private.confirm_payment(
  p_payment uuid, p_transaction_id text, p_requested_amount numeric, p_currency text,
  p_debited_amount numeric, p_at timestamptz, p_fee_mode text default null, p_method text default null)
returns table (outcome text, changed boolean, reason text, workspace_id uuid, payment_status public.payment_status, effect text,
               plan_code text, period_start timestamptz, period_end timestamptz, credits_added int,
               pages_status text, pages_deactivated uuid[], members_status text, members_removed uuid[])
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
  v_pstat text := 'not_needed';
  v_pdeact uuid[] := '{}';
  v_mstat text := 'not_needed';
  v_mrem uuid[] := '{}';
  v_keep uuid[];
  v_owner uuid;
  v_n int;
begin
  if p_payment is null or p_transaction_id is null or char_length(p_transaction_id) not between 1 and 200
     or p_requested_amount is null or p_currency is null or p_debited_amount is null or p_at is null
     or (p_fee_mode is not null and p_fee_mode not in ('ADD_ON', 'DEDUCTED')) or (p_method is not null and char_length(p_method) > 40) then
    raise exception 'Paiement, transaction, montants, devise et date obligatoires' using errcode = '22023';
  end if;
  select p.workspace_id into v_ws from public.payments p where p.id = p_payment;
  if v_ws is null then
    return query select 'not_found', false, null::text, null::uuid, null::public.payment_status, 'none', null::text,
                        null::timestamptz, null::timestamptz, 0, 'not_needed', '{}'::uuid[], 'not_needed', '{}'::uuid[];
    return;
  end if;
  -- Ordre des verrous : espace, puis ligne du paiement, puis abonnements.
  perform pg_advisory_xact_lock(hashtextextended(v_ws::text, 0));
  select * into pay from public.payments p where p.id = p_payment for update;
  if pay.status = 'succeeded' then
    return query select 'already_succeeded', false, null::text, v_ws, pay.status, 'none', null::text, null::timestamptz, null::timestamptz, 0,
                        coalesce(pay.pages_outcome, 'not_needed'), coalesce(pay.deactivated_page_ids, '{}'),
                        coalesce(pay.members_outcome, 'not_needed'), coalesce(pay.removed_member_ids, '{}');
    return;
  end if;
  if pay.status = 'manual' then
    return query select 'manual', false, split_part(pay.review_reason, ':', 1), v_ws, pay.status, 'none', null::text,
                        null::timestamptz, null::timestamptz, 0, 'not_needed', '{}'::uuid[], 'not_needed', '{}'::uuid[];
    return;
  end if;

  v_debited := case when p_debited_amount = trunc(p_debited_amount) and p_debited_amount >= 0 then p_debited_amount::bigint end;


  -- 1. Décision : tout ce qui peut mettre le paiement en revue manuelle, AVANT d'écrire quoi que ce soit.
  select sb.id, sb.plan_code, sb.status, sb.period_start, sb.period_end into s
    from public.subscriptions sb where sb.workspace_id = v_ws order by sb.created_at desc, sb.id desc limit 1;
  v_in_progress := s.id is not null and s.status in ('active', 'canceled') and s.period_start <= p_at and p_at < s.period_end;
  select pl.price_xaf, pl.monthly_credits into cur from public.plans pl where pl.code = s.plan_code;   -- formule de départ (null sans abonnement)
  select pl.price_xaf, pl.monthly_credits, pl.max_pages, pl.max_members into tgt from public.plans pl where pl.code = pay.plan_code;  -- formule payée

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
                        null::timestamptz, null::timestamptz, 0, 'not_needed', '{}'::uuid[], 'not_needed', '{}'::uuid[];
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

    -- Choix du client (0035) : seulement si l'espace dépasse la limite de la formule PAYÉE. Une Page ou un membre disparu entre-temps
    -- ne fait jamais échouer le paiement (il est déjà réussi) ; sans choix exploitable, on ne choisit pas à la place du client.
    select count(*) into v_n from public.pages g where g.workspace_id = v_ws and g.active;
    if v_n > tgt.max_pages then
      v_keep := array(select g.id from public.pages g where g.workspace_id = v_ws and g.id = any(pay.keep_page_ids)
                      order by array_position(pay.keep_page_ids, g.id) limit tgt.max_pages);
      if cardinality(v_keep) = 0 then
        v_pstat := 'choice_missing';
      else
        select coalesce(array_agg(rp.deactivated_page_id), '{}') into v_pdeact from private.replace_active_pages(v_ws, v_keep, tgt.max_pages) rp;
        v_pstat := 'applied';
      end if;
    end if;

    select w.owner_id into v_owner from public.workspaces w where w.id = v_ws for update;   -- le propriétaire d'AUJOURD'HUI reste
    select count(*) into v_n from public.workspace_members m where m.workspace_id = v_ws;
    if v_n > tgt.max_members then
      if pay.keep_member_ids is null
         or (cardinality(pay.keep_member_ids) > 0
             and not exists (select 1 from public.workspace_members m where m.workspace_id = v_ws and m.profile_id = any(pay.keep_member_ids))) then
        v_mstat := 'choice_missing';
      else
        v_keep := array(select m.profile_id from public.workspace_members m
                        where m.workspace_id = v_ws and (m.profile_id = v_owner or m.profile_id = any(pay.keep_member_ids))
                        order by (m.profile_id = v_owner) desc, array_position(pay.keep_member_ids, m.profile_id) limit tgt.max_members);
        -- Retrait = la même opération que removeMember (S06) : seule la ligne d'appartenance à CET espace disparaît ; profil, travail
        -- (created_by…) et appartenances aux autres espaces restent ; la personne peut être réinvitée.
        with gone as (
          delete from public.workspace_members m where m.workspace_id = v_ws and m.profile_id <> all(v_keep) returning m.profile_id
        ) select coalesce(array_agg(gone.profile_id), '{}') into v_mrem from gone;
        v_mstat := 'applied';
      end if;
    end if;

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

  update public.payments p
     set pages_outcome = v_pstat, deactivated_page_ids = v_pdeact, members_outcome = v_mstat, removed_member_ids = v_mrem
   where p.id = pay.id;
  return query select 'applied', true, null::text, v_ws, 'succeeded'::public.payment_status, v_effect, v_plan, v_start, v_end, v_credits,
                      v_pstat, v_pdeact, v_mstat, v_mrem;
end $$;

create function public.reserve_checkout(p_workspace uuid, p_purpose public.payment_purpose, p_amount_xaf bigint,
  p_idempotency_key uuid, p_at timestamptz, p_plan_code text default null, p_credits_qty int default null,
  p_keep_pages uuid[] default null, p_keep_members uuid[] default null)
returns table (outcome text, reason text, payment_id uuid, payment_status public.payment_status, checkout_id text, checkout_url text, checkout_expires_at timestamptz)
language sql security invoker set search_path = '' as $$
  select * from private.reserve_checkout(p_workspace, p_purpose, p_amount_xaf, p_idempotency_key, p_at, p_plan_code, p_credits_qty, p_keep_pages, p_keep_members) $$;

create function public.confirm_payment(p_payment uuid, p_transaction_id text, p_requested_amount numeric, p_currency text,
  p_debited_amount numeric, p_at timestamptz, p_fee_mode text default null, p_method text default null)
returns table (outcome text, changed boolean, reason text, workspace_id uuid, payment_status public.payment_status, effect text,
               plan_code text, period_start timestamptz, period_end timestamptz, credits_added int,
               pages_status text, pages_deactivated uuid[], members_status text, members_removed uuid[])
language sql security invoker set search_path = '' as $$
  select * from private.confirm_payment(p_payment, p_transaction_id, p_requested_amount, p_currency, p_debited_amount, p_at, p_fee_mode, p_method) $$;

-- ---------------------------------------------------------------------
-- D. Limite de membres tenue par la base
-- ---------------------------------------------------------------------
-- Formule de l'espace = celle de l'abonnement le plus récent (l'essai est Starter : 1 membre), comme l'API (memberLimitOf). Sans aucun
-- abonnement, la base n'impose rien (l'API applique la limite de Starter). La ligne de l'espace est verrouillée : deux acceptations
-- simultanées ne dépassent pas la limite. N'agit qu'à l'ajout : une équipe déjà au-dessus de la limite n'est pas touchée ici.
create or replace function private.enforce_member_limit()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_max int;
  v_n int;
begin
  perform 1 from public.workspaces w where w.id = new.workspace_id for update;
  select pl.max_members into v_max
    from public.subscriptions sb join public.plans pl on pl.code = sb.plan_code
    where sb.workspace_id = new.workspace_id order by sb.created_at desc, sb.id desc limit 1;
  if v_max is null then return new; end if;
  select count(*) into v_n from public.workspace_members m where m.workspace_id = new.workspace_id;
  if v_n >= v_max then
    raise exception 'Limite de membres atteinte (% pour cette formule)', v_max using errcode = '23514';
  end if;
  return new;
end $$;
create trigger t_workspace_members_limit before insert on public.workspace_members
  for each row execute function private.enforce_member_limit();

-- ---------------------------------------------------------------------
-- Droits : service_role seulement
-- ---------------------------------------------------------------------
do $$
declare
  f text;
begin
  foreach f in array array[
    'private.replace_active_pages(uuid, uuid[], int)',
    'public.replace_active_pages(uuid, uuid[], int)',
    'private.reserve_checkout(uuid, public.payment_purpose, bigint, uuid, timestamptz, text, int, uuid[], uuid[])',
    'public.reserve_checkout(uuid, public.payment_purpose, bigint, uuid, timestamptz, text, int, uuid[], uuid[])',
    'private.confirm_payment(uuid, text, numeric, text, numeric, timestamptz, text, text)',
    'public.confirm_payment(uuid, text, numeric, text, numeric, timestamptz, text, text)'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;
revoke all on function private.enforce_member_limit() from public, anon, authenticated;

commit;
