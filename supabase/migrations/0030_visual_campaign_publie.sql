-- =====================================================================
-- Pubeka — migration 0030 (S23) : un visuel IA et une campagne déjà publiée, sans fenêtre de course
--  1. use_visual_in_campaign accepte p_expected_version : version périmée = stale_version, rien d'écrit (une seule signature).
--  2. replace_visual_with_photo : campagne DÉJÀ publiée dont le client remplace le visuel IA par une photo (modification S18b).
--     Sous le verrou de la campagne et en une transaction : photo posée, campaigns.visual_id et ads.visual_id à null, anciens
--     visuels libérés s'ils ne sont plus utilisés (7 jours neufs). Idempotente : même photo = noop (jamais relancé en double).
--  3. Garde de campaigns.visual_id : verrouille la ligne du visuel et le marque « utilisé ». Une COPIE de campagne (insert avec
--     visual_id) ne peut donc plus finir avec used_in_campaign = false si l'original libère le visuel au même instant.
-- Ordre des verrous (unique, comme 0029) : campagne, puis visuels par identifiant croissant. La garde de la copie prend seulement
-- le verrou d'un visuel, sur une campagne qui n'existe pas encore : aucun cycle possible.
-- Aucune ancienne migration n'est modifiée.
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- 1. use_visual_in_campaign + p_expected_version (l'ancienne signature disparaît : pas de surcharge ambiguë pour PostgREST)
-- ---------------------------------------------------------------------
drop function public.use_visual_in_campaign(uuid, uuid, uuid, timestamptz);
drop function private.use_visual_in_campaign(uuid, uuid, uuid, timestamptz);

-- outcome : done | noop | stale_version | campaign_not_found | campaign_not_editable | visual_not_found | gone
-- stale_version : la version de la campagne n'est plus p_expected_version (contrôlé sous le verrou, avant tout choix) ; rien n'est écrit.
create or replace function private.use_visual_in_campaign(
  p_workspace uuid, p_campaign uuid, p_visual uuid, p_now timestamptz, p_expected_version int default null)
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

  select cp.visual_id, cp.status, cp.editable, cp.version into c
    from public.campaigns cp where cp.id = p_campaign and cp.workspace_id = p_workspace for update;
  if not found then
    return query select 'campaign_not_found'::text, null::text, null::uuid, null::int; return;
  end if;
  if c.status <> 'draft' or not c.editable then
    return query select 'campaign_not_editable'::text, null::text, null::uuid, null::int; return;
  end if;
  if p_expected_version is not null and c.version <> p_expected_version then
    return query select 'stale_version'::text, null::text, null::uuid, null::int; return;
  end if;
  v_old := c.visual_id;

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

create or replace function public.use_visual_in_campaign(
  p_workspace uuid, p_campaign uuid, p_visual uuid, p_now timestamptz, p_expected_version int default null)
returns table (outcome text, reason text, released_visual_id uuid, version int)
language sql security invoker set search_path = '' as
$$ select * from private.use_visual_in_campaign(p_workspace, p_campaign, p_visual, p_now, p_expected_version) $$;

-- ---------------------------------------------------------------------
-- 2. Campagne publiée : le visuel IA est remplacé par une photo de l'analyse
-- outcome : done | noop | campaign_not_found | source_not_found (inconnue, autre espace ou pas une image)
-- released_visual_ids : visuels libérés (7 jours neufs) ; vide si une autre campagne ou publicité les utilise encore.
-- version : version de la campagne après l'écriture (nulle si rien n'est écrit).
-- À appeler APRÈS l'accord de Meta : la fonction est rejouable sans effet (noop), jamais une nouvelle écriture chez Meta.
-- ---------------------------------------------------------------------
create or replace function private.replace_visual_with_photo(p_workspace uuid, p_campaign uuid, p_source uuid, p_now timestamptz)
returns table (outcome text, released_visual_ids uuid[], version int)
language plpgsql security definer set search_path = '' as $$
declare
  c record;
  v_ids uuid[];
  v_id uuid;
  v_released uuid[] := '{}';
  v_version int;
begin
  if p_workspace is null or p_campaign is null or p_source is null or p_now is null then
    raise exception 'Espace, campagne, photo et heure obligatoires' using errcode = '22023';
  end if;

  -- 1) la campagne d'abord
  select cp.visual_id, cp.visual_source_id into c
    from public.campaigns cp where cp.id = p_campaign and cp.workspace_id = p_workspace for update;
  if not found then
    return query select 'campaign_not_found'::text, '{}'::uuid[], null::int; return;
  end if;
  if not exists (select 1 from public.sources s where s.id = p_source and s.workspace_id = p_workspace and s.type = 'image') then
    return query select 'source_not_found'::text, '{}'::uuid[], null::int; return;
  end if;

  -- 2) puis les visuels de la campagne et de ses publicités, par identifiant croissant
  select coalesce(array_agg(x.id order by x.id), '{}') into v_ids from (
    select c.visual_id as id where c.visual_id is not null
    union
    select a.visual_id from public.ads a where a.campaign_id = p_campaign and a.workspace_id = p_workspace and a.visual_id is not null
  ) x;
  perform 1 from public.visuals vv where vv.id = any (v_ids) order by vv.id for update;

  if c.visual_id is null and c.visual_source_id is not distinct from p_source and cardinality(v_ids) = 0 then
    return query select 'noop'::text, '{}'::uuid[], null::int; return;
  end if;

  update public.campaigns set visual_id = null, visual_source_id = p_source
   where id = p_campaign returning campaigns.version into v_version;
  update public.ads set visual_id = null where campaign_id = p_campaign and workspace_id = p_workspace and visual_id is not null;

  foreach v_id in array v_ids loop
    if private.release_visual_if_unused(v_id, p_now) then
      v_released := v_released || v_id;
    end if;
  end loop;

  return query select 'done'::text, v_released, v_version;
end $$;

create or replace function public.replace_visual_with_photo(p_workspace uuid, p_campaign uuid, p_source uuid, p_now timestamptz)
returns table (outcome text, released_visual_ids uuid[], version int)
language sql security invoker set search_path = '' as
$$ select * from private.replace_visual_with_photo(p_workspace, p_campaign, p_source, p_now) $$;

-- ---------------------------------------------------------------------
-- 3. Garde de campaigns.visual_id : verrou de la ligne du visuel puis marque « utilisé ».
-- Avant : la garde lisait le visuel sans le verrouiller, donc une copie pouvait s'insérer pendant que l'original libérait ce visuel
-- (la copie, non validée, était invisible de release_visual_if_unused). Maintenant : si la libération passe d'abord, la copie
-- attend, revérifie les fichiers et remet used_in_campaign à true ; si la copie passe d'abord, la libération voit la copie et refuse.
-- ---------------------------------------------------------------------
create or replace function private.guard_campaign_visual()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v record;
begin
  if new.visual_id is not null
     and (tg_op = 'INSERT' or new.visual_id is distinct from old.visual_id or new.workspace_id is distinct from old.workspace_id) then
    select x.used_in_campaign, x.files_deleted_at, x.files_purge_claimed_at into v
      from public.visuals x where x.id = new.visual_id and x.workspace_id = new.workspace_id for update;
    if not found or v.files_deleted_at is not null or v.files_purge_claimed_at is not null then
      raise exception 'Le visuel doit être du même espace et garder ses fichiers' using errcode = '23514';
    end if;
    if not v.used_in_campaign then
      update public.visuals set used_in_campaign = true where id = new.visual_id;
    end if;
  end if;
  return new;
end $$;

-- ---------------------------------------------------------------------
-- 4. Droits : service_role seulement
-- ---------------------------------------------------------------------
revoke all on function private.use_visual_in_campaign(uuid, uuid, uuid, timestamptz, int)  from public, anon, authenticated;
revoke all on function public.use_visual_in_campaign(uuid, uuid, uuid, timestamptz, int)   from public, anon, authenticated;
revoke all on function private.replace_visual_with_photo(uuid, uuid, uuid, timestamptz)    from public, anon, authenticated;
revoke all on function public.replace_visual_with_photo(uuid, uuid, uuid, timestamptz)     from public, anon, authenticated;

grant execute on function private.use_visual_in_campaign(uuid, uuid, uuid, timestamptz, int) to service_role;
grant execute on function public.use_visual_in_campaign(uuid, uuid, uuid, timestamptz, int)  to service_role;
grant execute on function private.replace_visual_with_photo(uuid, uuid, uuid, timestamptz)   to service_role;
grant execute on function public.replace_visual_with_photo(uuid, uuid, uuid, timestamptz)    to service_role;

commit;
