-- =====================================================================
-- Pubeka — migration 0031 (S23) : un visuel montré par une publicité, ou en cours de publication, ne change plus de rendu
-- Défaut fermé : modifier les textes d'un visuel réécrit son rendu (update_visual_render). Le contrôle « déjà publié » se faisait dans
-- l'application, avant l'écriture ; une publication EN COURS n'était pas vue (la ligne ads n'existe pas encore) et pouvait envoyer
-- l'ancien rendu à Meta pendant que Pubeka enregistrait le nouveau.
--  1. update_visual_render (même signature, mêmes droits) : sous le verrou de la ligne du visuel, REFUSE (SQLSTATE 55006, message
--     « visual_published ») si une ligne ads du même espace montre le visuel, ou si une campagne du même espace qui l'utilise est en
--     `publishing` (le vrai état de réservation : le passage draft|rejected|error → publishing est fait en UNE instruction avant
--     l'envoi de la tâche, puis la tâche relit le visuel). Un NOUVEAU format reste permis : mêmes calques, tous les chemins déjà
--     présents inchangés, un chemin de plus. Réécrire ou retirer un format existant est refusé.
--  2. La bascule d'une campagne vers `publishing` prend le verrou partagé de la ligne de son visuel (même transaction que la
--     bascule). Une modification commencée avant tient le verrou exclusif : la bascule attend son COMMIT, donc la tâche de
--     publication lit le NOUVEAU rendu. Une bascule déjà validée est vue par la modification (nouvelle instruction, état validé) :
--     refus. Publication échouée ou abandonnée (statut ≠ publishing, aucune ligne ads) : la modification est libérée.
-- Ordre des verrous (le même que 0029 et 0030) : campagne, puis visuel. update_visual_render ne prend QUE la ligne du visuel et
-- lit les campagnes et publicités sans les verrouiller : aucun cycle possible avec use_visual_in_campaign, replace_visual_with_photo,
-- la suppression d'une campagne ni le ménage (claim_expired_visuals ne prend que des visuels).
-- Aucune ancienne migration n'est modifiée.
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- 1. update_visual_render : refus distinct sous le verrou du visuel
-- Retourne 1 si le visuel est mis à jour, 0 sinon (version périmée, autre espace, inconnu, fichiers supprimés ou réservés).
-- 55006 / visual_published : montré par une publicité ou en cours de publication, et la modification réécrit un rendu existant.
-- ---------------------------------------------------------------------
create or replace function private.update_visual_render(
  p_visual uuid, p_workspace uuid, p_expected_rev int, p_spec jsonb, p_layers jsonb, p_render_paths jsonb)
returns int language plpgsql security definer set search_path = '' as $$
declare
  v record;
  v_rev int;
begin
  if p_expected_rev is null or p_expected_rev < 0 then
    raise exception 'Version attendue invalide' using errcode = '22023';
  end if;
  if p_spec is null or jsonb_typeof(p_spec) <> 'object' or octet_length(p_spec::text) > 20000
     or not private.layers_ok(p_layers) or not private.render_paths_ok(p_workspace, p_render_paths) then
    raise exception 'Visuel invalide (spec, calques ou chemin hors de l''espace)' using errcode = '22023';
  end if;

  -- Le verrou de la ligne : tout ce qui suit est décidé sous lui, dans la même transaction que l'écriture.
  select x.layers, x.render_paths, x.spec into v
    from public.visuals x
   where x.id = p_visual and x.workspace_id = p_workspace
     and x.files_deleted_at is null and x.files_purge_claimed_at is null
   for update;
  if not found then
    return 0;
  end if;

  if exists (select 1 from public.ads a where a.workspace_id = p_workspace and a.visual_id = p_visual)
     or exists (select 1 from public.campaigns c
                 where c.workspace_id = p_workspace and c.visual_id = p_visual and c.status = 'publishing') then
    -- Montré ou en cours d'envoi : seul un format de plus est permis (calques identiques, chaque chemin existant inchangé).
    if v.layers is distinct from p_layers
       or jsonb_typeof(v.render_paths) <> 'object'
       or exists (select 1 from jsonb_each(v.render_paths) o where p_render_paths -> o.key is distinct from o.value) then
      raise exception 'visual_published' using errcode = '55006';
    end if;
  end if;

  v_rev := case when v.spec ->> 'rev' ~ '^[0-9]{1,9}$' then (v.spec ->> 'rev')::int end;
  if v_rev is distinct from p_expected_rev then
    return 0;
  end if;

  update public.visuals
     set spec = jsonb_set(p_spec, '{rev}', to_jsonb(p_expected_rev + 1)), layers = p_layers, render_paths = p_render_paths
   where id = p_visual;
  return 1;
end $$;

-- ---------------------------------------------------------------------
-- 2. Bascule vers « publishing » : verrou partagé du visuel (campagne déjà verrouillée par l'UPDATE : campagne puis visuel)
-- ---------------------------------------------------------------------
create or replace function private.lock_visual_when_publishing()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.visuals v where v.id = new.visual_id and v.workspace_id = new.workspace_id for share;
  return new;
end $$;

create trigger campaigns_lock_visual_when_publishing
  before update of status on public.campaigns
  for each row
  when (new.status = 'publishing' and old.status is distinct from 'publishing' and new.visual_id is not null)
  execute function private.lock_visual_when_publishing();

-- ---------------------------------------------------------------------
-- 3. Droits (service_role seulement, comme 0027 : create or replace garde ceux de la fonction, rappelés ici)
-- ---------------------------------------------------------------------
revoke all on function private.lock_visual_when_publishing() from public, anon, authenticated;
revoke all on function private.update_visual_render(uuid, uuid, int, jsonb, jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.update_visual_render(uuid, uuid, int, jsonb, jsonb, jsonb) from public, anon, authenticated;
grant execute on function private.update_visual_render(uuid, uuid, int, jsonb, jsonb, jsonb) to service_role;
grant execute on function public.update_visual_render(uuid, uuid, int, jsonb, jsonb, jsonb) to service_role;

commit;
