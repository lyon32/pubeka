-- =====================================================================
-- Pubeka — migration 0036 : une Page perdue chez Meta reste affichée, grisée, et ne se choisit nulle part
-- Décision de la personne (29/12/2026). Une Page « perdue » = une synchronisation RÉUSSIE et COMPLÈTE ne la rend plus (droits perdus, retirée
-- du portefeuille : EC-META-03). Jamais sur une erreur, un jeton expiré ou une liste incomplète : le code (sync.ts) ne pose la marque que
-- dans ce cas, et la retire quand une synchronisation complète la retrouve.
--  A. pages.lost_at : date de la perte (null = pas perdue). Lecture seule pour le client (le grant de colonnes de 0001 ne la contient pas).
--     Deux index pour le filtre par Page des campagnes (liste à curseur created_at, id) : par Page, et brouillons sans Page.
--  B. set_page_active : activer une Page perdue → 'lost' (rien ne change). Désactiver reste permis.
--  C. replace_active_pages : une Page perdue dans la liste → erreur PL001 (rien ne change).
--  D. reserve_checkout : une Page perdue dans le choix → refus 'page_lost' (aucun paiement créé).
--  E. confirm_payment : une Page perdue entre le choix et la confirmation est écartée du choix ; le paiement ne peut JAMAIS échouer pour cela
--     (sans autre Page gardée : pages_status = choice_missing, comme un choix absent).
-- Aucune ancienne migration n'est modifiée ; mêmes signatures, droits inchangés.
-- =====================================================================

begin;

alter table public.pages add column lost_at timestamptz;

create index campaigns_page_created_idx on public.campaigns (workspace_id, page_id, created_at desc, id desc);
create index campaigns_draft_nopage_idx on public.campaigns (workspace_id, created_at desc, id desc) where page_id is null and status = 'draft';

create or replace function private.set_page_active(
  ws uuid, p_page uuid, want boolean, max_pages int, p_period_start timestamptz default null)
returns text language plpgsql security definer set search_path = '' as $$
declare current_active boolean; v_lost timestamptz; n int;
begin
  perform 1 from public.workspaces w where w.id = ws for update;
  select p.active, p.lost_at into current_active, v_lost from public.pages p where p.id = p_page and p.workspace_id = ws;
  if not found then raise exception 'Page introuvable' using errcode = 'P0002'; end if;
  if current_active = want then return 'ok'; end if;
  if want then
    if v_lost is not null then return 'lost'; end if;
    select count(*) into n from public.pages p where p.workspace_id = ws and p.active;
    if n >= max_pages then return 'limit'; end if;
  elsif p_period_start is not null and exists (
    select 1 from public.page_activations a
    where a.workspace_id = ws and a.page_id = p_page and a.period_start = p_period_start
      and a.first_campaign_at is not null) then
    return 'locked';
  end if;
  update public.pages set active = want where id = p_page and workspace_id = ws;
  return 'ok';
end $$;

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
  if exists (select 1 from public.pages p where p.workspace_id = ws and p.id = any(v_ids) and p.lost_at is not null) then
    raise exception 'Page perdue chez Meta' using errcode = 'PL001';
  end if;
  return query
    with off as (
      update public.pages p set active = false where p.workspace_id = ws and p.active and p.id <> all(v_ids) returning p.id
    ), on_ as (
      update public.pages p set active = true where p.workspace_id = ws and not p.active and p.id = any(v_ids) returning p.id
    )
    select off.id from off where (select count(*) from on_) >= 0;
end $$;

create or replace function private.reserve_checkout(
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
    if exists (select 1 from public.pages g where g.workspace_id = p_workspace and g.id = any(v_pages) and g.lost_at is not null) then
      return query select 'refused', 'page_lost', null::uuid, null::public.payment_status, null::text, null::text, null::timestamptz;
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

create or replace function private.confirm_payment(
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
      v_keep := array(select g.id from public.pages g where g.workspace_id = v_ws and g.id = any(pay.keep_page_ids) and g.lost_at is null
                      order by array_position(pay.keep_page_ids, g.id) limit tgt.max_pages);
      if cardinality(v_keep) = 0 then
        v_pstat := 'choice_missing';
      else
        -- Une Page perdue chez Meta entre-temps (course avec une synchronisation) : le sous-bloc défait seulement ce choix, le paiement reste réussi.
        begin
          select coalesce(array_agg(rp.deactivated_page_id), '{}') into v_pdeact from private.replace_active_pages(v_ws, v_keep, tgt.max_pages) rp;
          v_pstat := 'applied';
        exception when sqlstate 'PL001' then
          v_pdeact := '{}';
          v_pstat := 'choice_missing';
        end;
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

commit;
