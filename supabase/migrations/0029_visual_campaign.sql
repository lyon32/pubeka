-- =====================================================================
-- Pubeka — migration 0029 (S23) : rattacher un visuel à une campagne sans jamais perdre ses fichiers
-- Règle : un visuel dont les fichiers sont supprimés, échus ou réservés par le ménage ne peut JAMAIS être rattaché à une campagne ;
-- le ménage (0025 claim_expired_visuals) ne prend JAMAIS un visuel utilisé. Les deux se décident sous le MÊME verrou de ligne.
--  1. campaigns.visual_id (nul = la photo de l'analyse, ou visual_source_id) ; exclusif avec visual_source_id (0024).
--  2. private.use_visual_in_campaign : choix, remplacement, retour à la photo, libération de l'ancien visuel (7 jours neufs).
--  3. Gardes : espace et fichiers vérifiés par déclencheur (écriture directe) ; suppression d'une campagne libère son visuel ;
--     « chosen » refuse un visuel supprimé, réservé ou échu non utilisé (le droit update(chosen) de 0001 est GARDÉ, mais borné).
-- Verrous (ordre unique, donc pas d'interblocage) : campagne, puis visuels par identifiant croissant.
-- Le solde de crédits n'a besoin d'aucune fonction : la vue credit_balances (0001) est lisible par tout membre (politique ledger_read).
-- Aucune ancienne migration n'est modifiée.
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- 1. Colonne, contrainte, index
-- ---------------------------------------------------------------------
alter table public.campaigns
  add column visual_id uuid references public.visuals(id) on delete set null,
  add constraint campaigns_visual_exclusive check (visual_id is null or visual_source_id is null);

create index campaigns_visual_idx on public.campaigns (visual_id) where visual_id is not null;
create index ads_visual_idx on public.ads (visual_id) where visual_id is not null;
-- Liste des visuels d'un espace, curseur stable (created_at, id) décroissant.
create index visuals_workspace_created_idx on public.visuals (workspace_id, created_at desc, id desc);

-- ---------------------------------------------------------------------
-- 2. Gardes
-- ---------------------------------------------------------------------
-- Écriture directe de campaigns.visual_id (service_role : authenticated n'a pas ce droit) : même espace, fichiers encore là.
create or replace function private.guard_campaign_visual()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.visual_id is not null
     and (tg_op = 'INSERT' or new.visual_id is distinct from old.visual_id or new.workspace_id is distinct from old.workspace_id) then
    if not exists (
      select 1 from public.visuals v
       where v.id = new.visual_id and v.workspace_id = new.workspace_id
         and v.files_deleted_at is null and v.files_purge_claimed_at is null
    ) then
      raise exception 'Le visuel doit être du même espace et garder ses fichiers' using errcode = '23514';
    end if;
  end if;
  return new;
end $$;
revoke all on function private.guard_campaign_visual() from public;

create trigger campaigns_guard_visual
  before insert or update of visual_id, workspace_id on public.campaigns
  for each row execute function private.guard_campaign_visual();

-- « chosen » : jamais sur un visuel supprimé, réservé par le ménage, ou échu et non utilisé. Décocher reste toujours possible.
-- SQLSTATE 55000 (état requis absent) : le code distingue ce refus d'une erreur de validation (23514).
create or replace function private.guard_visual_chosen()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.chosen and not old.chosen
     and (new.files_deleted_at is not null or new.files_purge_claimed_at is not null
          or (not new.used_in_campaign and new.files_expire_at is not null and new.files_expire_at <= now())) then
    raise exception 'Ce visuel n''a plus ses fichiers : il ne peut plus être choisi' using errcode = '55000';
  end if;
  return new;
end $$;
revoke all on function private.guard_visual_chosen() from public;

create trigger visuals_guard_chosen
  before update of chosen on public.visuals
  for each row execute function private.guard_visual_chosen();

-- ---------------------------------------------------------------------
-- 3. Libération d'un visuel que plus personne n'utilise : 7 jours neufs (sinon le ménage le prendrait aussitôt).
-- L'appelant tient déjà le verrou de la ligne du visuel. p_except_campaign : campagne en cours de suppression (ses publicités
-- partent avec elle, mais leur suppression en cascade peut ne pas être encore visible ici). Retourne true si libéré.
-- ---------------------------------------------------------------------
create or replace function private.release_visual_if_unused(p_visual uuid, p_now timestamptz, p_except_campaign uuid default null)
returns boolean language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  if exists (select 1 from public.campaigns c where c.visual_id = p_visual and c.id is distinct from p_except_campaign)
     or exists (select 1 from public.ads a where a.visual_id = p_visual and a.campaign_id is distinct from p_except_campaign) then
    return false;
  end if;
  update public.visuals
     set used_in_campaign = false, files_expire_at = p_now + interval '7 days'
   where id = p_visual and files_deleted_at is null and files_purge_claimed_at is null;
  get diagnostics n = row_count;
  return n = 1;
end $$;

-- Suppression d'une campagne : son visuel est libéré s'il n'est plus utilisé. Même ordre de verrous (campagne, puis visuel).
create or replace function private.release_visual_of_deleted_campaign()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if old.visual_id is not null then
    perform 1 from public.visuals v where v.id = old.visual_id for update;
    perform private.release_visual_if_unused(old.visual_id, now(), old.id);
  end if;
  return old;
end $$;
revoke all on function private.release_visual_of_deleted_campaign() from public;

create trigger campaigns_release_visual
  after delete on public.campaigns
  for each row execute function private.release_visual_of_deleted_campaign();

-- ---------------------------------------------------------------------
-- 4. Choix d'un visuel pour une campagne brouillon. p_visual nul = revenir à la photo.
-- outcome : done | noop | campaign_not_found | campaign_not_editable | visual_not_found | gone
-- reason (gone seulement) : deleted | reserved | expired. released_visual_id : l'ancien visuel libéré (7 jours neufs), sinon nul.
-- version : version de la campagne après l'appel (nulle si rien n'est écrit).
-- Choisir un visuel efface visual_source_id (exclusifs). « Échu » ne s'applique pas à un visuel déjà utilisé : le ménage ne le prend
-- jamais, et l'appel reste idempotent après la date d'origine.
-- ---------------------------------------------------------------------
create or replace function private.use_visual_in_campaign(p_workspace uuid, p_campaign uuid, p_visual uuid, p_now timestamptz)
returns table (outcome text, reason text, released_visual_id uuid, version int)
language plpgsql security definer set search_path = '' as $$
declare
  c record;
  v record;
  v_old uuid;
  v_released uuid;
  v_version int;
begin
  if p_workspace is null or p_campaign is null or p_now is null then
    raise exception 'Espace, campagne et heure obligatoires' using errcode = '22023';
  end if;

  -- 1) la campagne d'abord (sérialise les appels sur la même campagne et fige son visuel actuel)
  select cp.visual_id, cp.status, cp.editable, cp.version into c
    from public.campaigns cp where cp.id = p_campaign and cp.workspace_id = p_workspace for update;
  if not found then
    return query select 'campaign_not_found'::text, null::text, null::uuid, null::int; return;
  end if;
  if c.status <> 'draft' or not c.editable then
    return query select 'campaign_not_editable'::text, null::text, null::uuid, null::int; return;
  end if;
  v_old := c.visual_id;

  -- 2) puis les visuels concernés, par identifiant croissant : deux campagnes qui échangent leurs visuels ne s'interbloquent pas.
  perform 1 from public.visuals x
   where x.workspace_id = p_workspace and x.id in (p_visual, v_old)
   order by x.id for update;

  if p_visual is not null then
    select x.files_deleted_at, x.files_purge_claimed_at, x.files_expire_at, x.used_in_campaign into v
      from public.visuals x where x.id = p_visual and x.workspace_id = p_workspace;
    if not found then
      return query select 'visual_not_found'::text, null::text, null::uuid, null::int; return;
    end if;
    if v.files_deleted_at is not null then
      return query select 'gone'::text, 'deleted'::text, null::uuid, null::int; return;
    end if;
    if v.files_purge_claimed_at is not null then
      return query select 'gone'::text, 'reserved'::text, null::uuid, null::int; return;
    end if;
    if not v.used_in_campaign and v.files_expire_at is not null and v.files_expire_at <= p_now then
      return query select 'gone'::text, 'expired'::text, null::uuid, null::int; return;
    end if;
  end if;

  if v_old is not distinct from p_visual then
    return query select 'noop'::text, null::text, null::uuid, null::int; return;
  end if;

  if p_visual is not null then
    update public.visuals set used_in_campaign = true where id = p_visual;
  end if;
  update public.campaigns set visual_id = p_visual, visual_source_id = null
   where id = p_campaign returning campaigns.version into v_version;

  if v_old is not null and private.release_visual_if_unused(v_old, p_now) then
    v_released := v_old;
  end if;

  return query select 'done'::text, null::text, v_released, v_version;
end $$;

-- ---------------------------------------------------------------------
-- 5. Enrobage public (PostgREST n'expose pas `private`) et droits : service_role seulement
-- ---------------------------------------------------------------------
create or replace function public.use_visual_in_campaign(p_workspace uuid, p_campaign uuid, p_visual uuid, p_now timestamptz)
returns table (outcome text, reason text, released_visual_id uuid, version int)
language sql security invoker set search_path = '' as $$ select * from private.use_visual_in_campaign(p_workspace, p_campaign, p_visual, p_now) $$;

revoke all on function private.use_visual_in_campaign(uuid, uuid, uuid, timestamptz)        from public, anon, authenticated;
revoke all on function private.release_visual_if_unused(uuid, timestamptz, uuid)             from public, anon, authenticated;
revoke all on function public.use_visual_in_campaign(uuid, uuid, uuid, timestamptz)         from public, anon, authenticated;

grant execute on function private.use_visual_in_campaign(uuid, uuid, uuid, timestamptz)     to service_role;
grant execute on function private.release_visual_if_unused(uuid, timestamptz, uuid)          to service_role;
grant execute on function public.use_visual_in_campaign(uuid, uuid, uuid, timestamptz)      to service_role;

commit;
