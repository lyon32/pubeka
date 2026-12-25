-- =====================================================================
-- Pubeka — migration 0027 (S22) : le design d'une génération, le coût du détourage, les calques livrés avec la scène
--  1. generation_jobs.design : le résultat du Designer et du détourage, écrit UNE fois (store_job_design rend le gagnant).
--     Même traitement de droits que `request` (0026) : lisible par les membres de l'espace, jamais écrit par le navigateur.
--  2. record_provider_usage : compte le coût d'un appel fournisseur hors génération (détourage), sans crédit ni registre.
--  3. finish_attempt redéfinie : insère aussi `layers` et `render_paths`. Mêmes contrôles qu'en 0025 ; chaque chemin de rendu
--     passe le contrôle de chemin d'espace de la scène (private.workspace_path_ok). Appelants sans ces champs : inchangés.
--  4. update_visual_render : mise à jour atomique d'un visuel modifié, gardée par la version du spec (rev).
-- Le ménage à 7 jours (claim_expired_visuals) rendait déjà render_paths : rien à changer, voir les tests.
-- Aucune ancienne migration n'est modifiée.
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- 1. design : colonne bornée (40 000 octets : jusqu'à 6 visuels de taille maximale, plus que `request`), écriture unique
-- ---------------------------------------------------------------------
alter table public.generation_jobs
  add column design jsonb
    check (design is null or (jsonb_typeof(design) = 'object' and octet_length(design::text) <= 40000));

-- Filet : même un appel direct ne peut pas remplacer un design déjà écrit.
create or replace function private.design_write_once()
returns trigger language plpgsql set search_path = '' as $$
begin
  if old.design is not null and new.design is distinct from old.design then
    raise exception 'Le design d''une génération s''écrit une seule fois' using errcode = '23505';
  end if;
  return new;
end $$;
create trigger generation_jobs_design_write_once before update of design on public.generation_jobs
  for each row execute function private.design_write_once();

-- Écrit le design si la génération n'en a pas encore, et rend le design GAGNANT (le sien, ou celui d'un concurrent).
-- Refus : autre espace ou inconnue (P0002), terminée sans design (23505), design absent / pas un objet / > 40 000 octets (22023).
-- Un design déjà écrit reste rendu même si la génération est terminée (relecture d'une tâche rejouée).
create or replace function private.store_job_design(p_job uuid, p_workspace uuid, p_design jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare j public.generation_jobs%rowtype;
begin
  if p_design is null or jsonb_typeof(p_design) <> 'object' or octet_length(p_design::text) > 40000 then
    raise exception 'Design invalide : objet de 40 000 octets au plus' using errcode = '22023';
  end if;
  select * into j from public.generation_jobs where id = p_job and workspace_id = p_workspace for update;
  if not found then
    raise exception 'Génération introuvable' using errcode = 'P0002';
  end if;
  if j.design is not null then
    return j.design;
  end if;
  if j.status not in ('queued', 'running') then
    raise exception 'Génération terminée : design refusé' using errcode = '23505';
  end if;
  update public.generation_jobs set design = p_design where id = p_job;
  return p_design;
end $$;

-- ---------------------------------------------------------------------
-- 2. Coût d'un appel fournisseur hors génération (détourage)
-- ---------------------------------------------------------------------
-- Aucun crédit, aucune ligne de registre, aucune tentative : seulement provider_usage (dépense, requêtes, échecs).
-- Même verrou fournisseur que create_generation : le contrôle du budget voit toujours une dépense complète.
create or replace function private.record_provider_usage(p_provider text, p_cost_usd numeric, p_failed boolean)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if p_cost_usd is null or p_failed is null or p_cost_usd not between 0 and 100000 then
    raise exception 'Coût invalide' using errcode = '22023';
  end if;
  if not exists (select 1 from public.media_providers pr where pr.code = p_provider) then
    raise exception 'Fournisseur inconnu' using errcode = 'P0002';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('provider:' || p_provider, 0));
  perform private.add_provider_usage(p_provider, p_cost_usd, p_failed);
end $$;

-- ---------------------------------------------------------------------
-- 3. Contrôles de chemin et de forme (partagés par finish_attempt et update_visual_render)
-- ---------------------------------------------------------------------
-- Un chemin de stockage appartient à l'espace : préfixe `<espace>/`, pas d'antislash, aucun segment vide, `.` ou `..`.
create or replace function private.workspace_path_ok(p_workspace uuid, p_path text)
returns boolean language sql immutable set search_path = '' as $$
  select left(coalesce(p_path, ''), 37) = p_workspace::text || '/'
     and strpos(coalesce(p_path, ''), '\') = 0
     and not exists (select 1 from unnest(string_to_array(coalesce(p_path, ''), '/')) seg where seg in ('', '.', '..'))
$$;

-- render_paths : objet de 20 000 octets au plus, dont chaque valeur est un chemin texte de l'espace.
create or replace function private.render_paths_ok(p_workspace uuid, p_paths jsonb)
returns boolean language sql immutable set search_path = '' as $$
  select coalesce(jsonb_typeof(p_paths) = 'object' and octet_length(p_paths::text) <= 20000
     and not exists (select 1 from jsonb_each(p_paths) e
                      where jsonb_typeof(e.value) <> 'string' or not private.workspace_path_ok(p_workspace, e.value #>> '{}')), false)
$$;

-- layers : tableau de 20 000 octets au plus.
create or replace function private.layers_ok(p_layers jsonb)
returns boolean language sql immutable set search_path = '' as $$
  select coalesce(jsonb_typeof(p_layers) = 'array' and octet_length(p_layers::text) <= 20000, false)
$$;

-- ---------------------------------------------------------------------
-- 4. finish_attempt : layers et render_paths dans le même insert (reste identique à 0025)
-- ---------------------------------------------------------------------
-- p_visuals : [{slot, kind, spec, scene_path, files_expire_at, layers?, render_paths?}]. outcome : done | noop | ignored.
-- ignored = tentative remplacée/annulée (ou job déjà terminé) : aucun visuel, mais le coût réel est enregistré (absorbé par Pubeka).
-- layers (tableau) et render_paths (objet de chemins de l'espace) sont facultatifs : absents = '[]' et '{}', comme avant.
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
       and private.workspace_path_ok(j.workspace_id, v ->> 'scene_path')
       and (not (v ? 'layers') or private.layers_ok(v -> 'layers'))
       and (not (v ? 'render_paths') or private.render_paths_ok(j.workspace_id, v -> 'render_paths'))
     );
    if v_bad > 0 then
      raise exception 'Visuel invalide (créneau, type, spec, calques ou chemin hors de l''espace)' using errcode = '22023';
    end if;
    insert into public.visuals (workspace_id, page_id, generation_job_id, slot, kind, spec, scene_path, files_expire_at, layers, render_paths)
    select j.workspace_id, j.page_id, v_job, (v ->> 'slot')::int, v ->> 'kind', v -> 'spec', v ->> 'scene_path',
           nullif(v ->> 'files_expire_at', '')::timestamptz, coalesce(v -> 'layers', '[]'::jsonb), coalesce(v -> 'render_paths', '{}'::jsonb)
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

-- ---------------------------------------------------------------------
-- 5. update_visual_render : mise à jour atomique d'un visuel modifié
-- ---------------------------------------------------------------------
-- UNE seule instruction : la garde de version (spec.rev attendu), l'espace et l'état des fichiers sont réévalués sous le verrou
-- de la ligne. Deux modifications de la même version : la première passe, la seconde obtient 0.
-- Retourne 1 si le visuel est mis à jour (spec.rev = attendu + 1, posé ici), 0 sinon : version périmée ou absente (visuel v0 de S21),
-- autre espace, visuel inconnu, fichiers supprimés ou réservés par le ménage. Formes invalides : 22023.
create or replace function private.update_visual_render(
  p_visual uuid, p_workspace uuid, p_expected_rev int, p_spec jsonb, p_layers jsonb, p_render_paths jsonb)
returns int language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  if p_expected_rev is null or p_expected_rev < 0 then
    raise exception 'Version attendue invalide' using errcode = '22023';
  end if;
  if p_spec is null or jsonb_typeof(p_spec) <> 'object' or octet_length(p_spec::text) > 20000
     or not private.layers_ok(p_layers) or not private.render_paths_ok(p_workspace, p_render_paths) then
    raise exception 'Visuel invalide (spec, calques ou chemin hors de l''espace)' using errcode = '22023';
  end if;
  update public.visuals
     set spec = jsonb_set(p_spec, '{rev}', to_jsonb(p_expected_rev + 1)), layers = p_layers, render_paths = p_render_paths
   where id = p_visual and workspace_id = p_workspace
     and files_deleted_at is null and files_purge_claimed_at is null
     and case when spec ->> 'rev' ~ '^[0-9]{1,9}$' then (spec ->> 'rev')::int end = p_expected_rev;
  get diagnostics n = row_count;
  return n;
end $$;

-- ---------------------------------------------------------------------
-- 6. Enrobages publics (service_role seulement) et droits
-- ---------------------------------------------------------------------
create or replace function public.store_job_design(p_job uuid, p_workspace uuid, p_design jsonb)
returns jsonb language sql security invoker set search_path = '' as $$ select private.store_job_design(p_job, p_workspace, p_design) $$;
create or replace function public.record_provider_usage(p_provider text, p_cost_usd numeric, p_failed boolean)
returns void language sql security invoker set search_path = '' as $$ select private.record_provider_usage(p_provider, p_cost_usd, p_failed) $$;
create or replace function public.update_visual_render(
  p_visual uuid, p_workspace uuid, p_expected_rev int, p_spec jsonb, p_layers jsonb, p_render_paths jsonb)
returns int language sql security invoker set search_path = '' as $$ select private.update_visual_render(p_visual, p_workspace, p_expected_rev, p_spec, p_layers, p_render_paths) $$;

revoke all on function private.design_write_once()                                       from public, anon, authenticated;
revoke all on function private.store_job_design(uuid, uuid, jsonb)                       from public, anon, authenticated;
revoke all on function private.record_provider_usage(text, numeric, boolean)             from public, anon, authenticated;
revoke all on function private.workspace_path_ok(uuid, text)                             from public, anon, authenticated;
revoke all on function private.render_paths_ok(uuid, jsonb)                              from public, anon, authenticated;
revoke all on function private.layers_ok(jsonb)                                          from public, anon, authenticated;
revoke all on function private.finish_attempt(uuid, text, numeric, jsonb)                from public, anon, authenticated;
revoke all on function private.update_visual_render(uuid, uuid, int, jsonb, jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.store_job_design(uuid, uuid, jsonb)                        from public, anon, authenticated;
revoke all on function public.record_provider_usage(text, numeric, boolean)              from public, anon, authenticated;
revoke all on function public.update_visual_render(uuid, uuid, int, jsonb, jsonb, jsonb) from public, anon, authenticated;

grant execute on function private.store_job_design(uuid, uuid, jsonb)                    to service_role;
grant execute on function private.record_provider_usage(text, numeric, boolean)          to service_role;
grant execute on function private.workspace_path_ok(uuid, text)                          to service_role;
grant execute on function private.render_paths_ok(uuid, jsonb)                           to service_role;
grant execute on function private.layers_ok(jsonb)                                       to service_role;
grant execute on function private.finish_attempt(uuid, text, numeric, jsonb)             to service_role;
grant execute on function private.update_visual_render(uuid, uuid, int, jsonb, jsonb, jsonb) to service_role;
grant execute on function public.store_job_design(uuid, uuid, jsonb)                     to service_role;
grant execute on function public.record_provider_usage(text, numeric, boolean)           to service_role;
grant execute on function public.update_visual_render(uuid, uuid, int, jsonb, jsonb, jsonb) to service_role;

commit;
