-- =====================================================================
-- Pubeka — migration 0028 (S22, correctif) : UN SEUL détourage payé par (espace, photo)
-- Défaut : deux générations simultanées avec la même photo, ou le rejeu de `media.design` après un envoi payant, payaient deux
-- détourages (le cache n'existe qu'APRÈS l'attente du résultat).
-- Correctif : une réservation atomique par (espace, empreinte sha-256 de la photo), prise AVANT l'envoi payant.
--   reserved  : prise, rien n'est encore enregistré (l'envoi est peut-être parti : résultat INCONNU tant que l'état n'a pas changé)
--   sent      : envoi accepté, identifiant de requête enregistré -> tout le monde RELIT cette requête, personne ne repaie
--   uncertain : envoi au résultat incertain, aucun identifiant -> JAMAIS renvoyé automatiquement (EC-META-05)
--   failed    : échec certain après l'envoi (fournisseur ou résultat inutilisable)
-- Un détourage réussi supprime la réservation (le cache de stockage fait foi). Un refus certain (rien n'est parti) aussi.
-- Règle d'une tâche tuée (jamais bloquée pour toujours, jamais renvoyée seule) :
--   * toute réservation (reserved, sent, uncertain) : la MÊME génération ne renvoie jamais (elle relit la requête si elle est connue) ;
--     une AUTRE génération (nouvelle demande du client) ne reprend qu'après 1 heure d'inactivité. Ainsi une photo livrée par le
--     fournisseur mais dont le téléchargement est refusé à chaque fois ne bloque pas le client plus d'une heure.
--   * sent, avant cette heure : la requête est relue par son identifiant, sans payer.
--   * Toutes les fonctions qui modifient une réservation prennent le MÊME verrou consultatif (espace, photo) : une ligne ne peut pas
--     disparaître entre l'insertion et la lecture de claim_cutout.
--   * failed    : seule une génération créée APRÈS l'échec peut réessayer ; celles qui attendaient échouent franchement.
-- Table dans le schéma `private` (non exposé), RLS activée sans aucune politique, fonctions réservées à service_role.
-- Aucune ancienne migration n'est modifiée.
-- =====================================================================

begin;

create table private.cutout_claims (
  workspace_id uuid        not null references public.workspaces(id) on delete cascade,
  photo_sha    text        not null check (photo_sha ~ '^[0-9a-f]{64}$'),
  job_id       uuid        not null references public.generation_jobs(id) on delete cascade,
  state        text        not null check (state in ('reserved', 'sent', 'uncertain', 'failed')),
  provider     text,
  request_id   text        check (request_id is null or char_length(request_id) between 1 and 200),
  endpoint     text        check (endpoint is null or char_length(endpoint) between 1 and 200),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  primary key (workspace_id, photo_sha),
  constraint cutout_claims_sent_has_request check (state <> 'sent' or (provider is not null and request_id is not null and endpoint is not null))
);
alter table private.cutout_claims enable row level security;
revoke all on table private.cutout_claims from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- Prise de la réservation. Rend {outcome:'won'} ou {outcome:'lost', state, own, provider, request_id, endpoint}.
-- ---------------------------------------------------------------------
create or replace function private.claim_cutout(p_workspace uuid, p_sha text, p_job uuid, p_now timestamptz)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare c private.cutout_claims%rowtype; v_queued timestamptz; n int; v_take boolean;
begin
  if p_sha is null or p_sha !~ '^[0-9a-f]{64}$' or p_now is null then
    raise exception 'Empreinte de photo invalide' using errcode = '22023';
  end if;
  select g.queued_at into v_queued from public.generation_jobs g where g.id = p_job and g.workspace_id = p_workspace;
  if not found then
    raise exception 'Génération introuvable' using errcode = 'P0002';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('cutout:' || p_workspace::text || ':' || p_sha, 0));
  insert into private.cutout_claims (workspace_id, photo_sha, job_id, state, created_at, updated_at)
    values (p_workspace, p_sha, p_job, 'reserved', p_now, p_now)
    on conflict (workspace_id, photo_sha) do nothing;
  get diagnostics n = row_count;
  if n = 1 then
    return jsonb_build_object('outcome', 'won');
  end if;
  select * into c from private.cutout_claims where workspace_id = p_workspace and photo_sha = p_sha for update;
  if not found then
    -- Impossible tant que toutes les écritures prennent le verrou ci-dessus : jamais un « lost » sans état.
    raise exception 'Réservation de détourage disparue' using errcode = '40001';
  end if;
  v_take := case c.state
    when 'failed' then v_queued > c.updated_at
    else c.job_id <> p_job and p_now - c.updated_at > interval '1 hour'  -- reserved, sent, uncertain
  end;
  if v_take then
    update private.cutout_claims
       set job_id = p_job, state = 'reserved', provider = null, request_id = null, endpoint = null, updated_at = p_now
     where workspace_id = p_workspace and photo_sha = p_sha;
    return jsonb_build_object('outcome', 'won');
  end if;
  return jsonb_build_object('outcome', 'lost', 'state', c.state, 'own', c.job_id = p_job,
    'provider', c.provider, 'request_id', c.request_id, 'endpoint', c.endpoint);
end $$;

-- Envoi accepté : l'identifiant de requête est enregistré (seul le détenteur de la réservation).
create or replace function private.mark_cutout_sent(
  p_workspace uuid, p_sha text, p_job uuid, p_provider text, p_request_id text, p_endpoint text, p_now timestamptz)
returns boolean language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  perform pg_advisory_xact_lock(hashtextextended('cutout:' || p_workspace::text || ':' || p_sha, 0));
  update private.cutout_claims
     set state = 'sent', provider = p_provider, request_id = p_request_id, endpoint = p_endpoint, updated_at = p_now
   where workspace_id = p_workspace and photo_sha = p_sha and job_id = p_job and state = 'reserved';
  get diagnostics n = row_count;
  return n = 1;
end $$;

-- Envoi au résultat incertain : plus jamais renvoyé automatiquement.
create or replace function private.mark_cutout_uncertain(p_workspace uuid, p_sha text, p_job uuid, p_now timestamptz)
returns boolean language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  perform pg_advisory_xact_lock(hashtextextended('cutout:' || p_workspace::text || ':' || p_sha, 0));
  update private.cutout_claims set state = 'uncertain', updated_at = p_now
   where workspace_id = p_workspace and photo_sha = p_sha and job_id = p_job and state = 'reserved';
  get diagnostics n = row_count;
  return n = 1;
end $$;

-- Refus certain (rien n'est parti) : la réservation est libérée.
create or replace function private.release_cutout(p_workspace uuid, p_sha text, p_job uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  perform pg_advisory_xact_lock(hashtextextended('cutout:' || p_workspace::text || ':' || p_sha, 0));
  delete from private.cutout_claims
   where workspace_id = p_workspace and photo_sha = p_sha and job_id = p_job and state = 'reserved';
  get diagnostics n = row_count;
  return n = 1;
end $$;

-- Échec certain APRÈS un envoi accepté (fournisseur ou résultat inutilisable) : les générations qui attendaient échouent.
create or replace function private.fail_cutout(p_workspace uuid, p_sha text, p_now timestamptz)
returns boolean language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  perform pg_advisory_xact_lock(hashtextextended('cutout:' || p_workspace::text || ':' || p_sha, 0));
  update private.cutout_claims set state = 'failed', updated_at = p_now
   where workspace_id = p_workspace and photo_sha = p_sha and state = 'sent';
  get diagnostics n = row_count;
  return n = 1;
end $$;

-- Détourage réussi et copié dans le cache : la réservation n'a plus d'objet.
create or replace function private.complete_cutout(p_workspace uuid, p_sha text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  perform pg_advisory_xact_lock(hashtextextended('cutout:' || p_workspace::text || ':' || p_sha, 0));
  delete from private.cutout_claims where workspace_id = p_workspace and photo_sha = p_sha;
  get diagnostics n = row_count;
  return n = 1;
end $$;

-- ---------------------------------------------------------------------
-- Enrobages publics (PostgREST n'expose pas `private`) et droits : service_role seulement
-- ---------------------------------------------------------------------
create or replace function public.claim_cutout(p_workspace uuid, p_sha text, p_job uuid, p_now timestamptz)
returns jsonb language sql security invoker set search_path = '' as $$ select private.claim_cutout(p_workspace, p_sha, p_job, p_now) $$;
create or replace function public.mark_cutout_sent(
  p_workspace uuid, p_sha text, p_job uuid, p_provider text, p_request_id text, p_endpoint text, p_now timestamptz)
returns boolean language sql security invoker set search_path = '' as $$ select private.mark_cutout_sent(p_workspace, p_sha, p_job, p_provider, p_request_id, p_endpoint, p_now) $$;
create or replace function public.mark_cutout_uncertain(p_workspace uuid, p_sha text, p_job uuid, p_now timestamptz)
returns boolean language sql security invoker set search_path = '' as $$ select private.mark_cutout_uncertain(p_workspace, p_sha, p_job, p_now) $$;
create or replace function public.release_cutout(p_workspace uuid, p_sha text, p_job uuid)
returns boolean language sql security invoker set search_path = '' as $$ select private.release_cutout(p_workspace, p_sha, p_job) $$;
create or replace function public.fail_cutout(p_workspace uuid, p_sha text, p_now timestamptz)
returns boolean language sql security invoker set search_path = '' as $$ select private.fail_cutout(p_workspace, p_sha, p_now) $$;
create or replace function public.complete_cutout(p_workspace uuid, p_sha text)
returns boolean language sql security invoker set search_path = '' as $$ select private.complete_cutout(p_workspace, p_sha) $$;

revoke all on function private.claim_cutout(uuid, text, uuid, timestamptz)                                  from public, anon, authenticated;
revoke all on function private.mark_cutout_sent(uuid, text, uuid, text, text, text, timestamptz)            from public, anon, authenticated;
revoke all on function private.mark_cutout_uncertain(uuid, text, uuid, timestamptz)                         from public, anon, authenticated;
revoke all on function private.release_cutout(uuid, text, uuid)                                             from public, anon, authenticated;
revoke all on function private.fail_cutout(uuid, text, timestamptz)                                         from public, anon, authenticated;
revoke all on function private.complete_cutout(uuid, text)                                                  from public, anon, authenticated;
revoke all on function public.claim_cutout(uuid, text, uuid, timestamptz)                                   from public, anon, authenticated;
revoke all on function public.mark_cutout_sent(uuid, text, uuid, text, text, text, timestamptz)             from public, anon, authenticated;
revoke all on function public.mark_cutout_uncertain(uuid, text, uuid, timestamptz)                          from public, anon, authenticated;
revoke all on function public.release_cutout(uuid, text, uuid)                                              from public, anon, authenticated;
revoke all on function public.fail_cutout(uuid, text, timestamptz)                                          from public, anon, authenticated;
revoke all on function public.complete_cutout(uuid, text)                                                   from public, anon, authenticated;

grant execute on function private.claim_cutout(uuid, text, uuid, timestamptz)                               to service_role;
grant execute on function private.mark_cutout_sent(uuid, text, uuid, text, text, text, timestamptz)         to service_role;
grant execute on function private.mark_cutout_uncertain(uuid, text, uuid, timestamptz)                      to service_role;
grant execute on function private.release_cutout(uuid, text, uuid)                                          to service_role;
grant execute on function private.fail_cutout(uuid, text, timestamptz)                                      to service_role;
grant execute on function private.complete_cutout(uuid, text)                                               to service_role;
grant execute on function public.claim_cutout(uuid, text, uuid, timestamptz)                                to service_role;
grant execute on function public.mark_cutout_sent(uuid, text, uuid, text, text, text, timestamptz)          to service_role;
grant execute on function public.mark_cutout_uncertain(uuid, text, uuid, timestamptz)                       to service_role;
grant execute on function public.release_cutout(uuid, text, uuid)                                           to service_role;
grant execute on function public.fail_cutout(uuid, text, timestamptz)                                       to service_role;
grant execute on function public.complete_cutout(uuid, text)                                                to service_role;

commit;
