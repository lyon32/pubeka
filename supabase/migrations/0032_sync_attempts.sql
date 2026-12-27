-- =====================================================================
-- 0032 · Rotation de la synchronisation avec Meta (TR-PLA-05, TR-PLA-06)
-- Une passe examine un nombre borné de campagnes, les plus anciennement SYNCHRONISÉES d'abord. Une campagne en échec permanent
-- (jeton révoqué, objet disparu) garde sa vieille date : elle repassait toujours en tête, et un lot entier d'échecs privait les
-- autres campagnes de toute mise à jour.
--  1. status_attempted_at, stats_attempted_at : heure du dernier ESSAI, réussi ou non. Le tri se fait d'abord sur elle : chaque
--     campagne a son tour. status_synced_at et stats_synced_at (montrées au client) ne bougent toujours que sur un succès.
--  2. bump_version : ces deux colonnes ne changent pas la version (EC-TEAM-08), comme les autres dates de synchronisation.
-- Aucune donnée n'est modifiée. Les colonnes ne sont pas inscriptibles par un membre (droits par colonne, inchangés).
-- =====================================================================

begin;

alter table public.campaigns
  add column status_attempted_at timestamptz,
  add column stats_attempted_at  timestamptz;

create or replace function private.bump_version()
returns trigger language plpgsql set search_path = '' as $$
declare
  sync_columns constant text[] := array['status_synced_at','stats_synced_at','status_attempted_at','stats_attempted_at','stats_refresh_requested_at','stats_sync_error','updated_at','lock_pause_failures','lock_pause_retry_at'];
begin
  if (to_jsonb(new) - sync_columns) is distinct from (to_jsonb(old) - sync_columns) then
    new.version := old.version + 1;
  else
    new.version := old.version;
  end if;
  return new;
end $$;

commit;
