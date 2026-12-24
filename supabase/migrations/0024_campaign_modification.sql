-- =====================================================================
-- Pubeka — migration 0024 (S18b) : modifier une publicité déjà lancée
--  1. rejected → in_review : la correction d'un refus MODIFIE la publicité chez Meta au lieu de supprimer et recréer la campagne. Meta
--     relance alors un examen (https://www.facebook.com/business/help/204798856225114). 23 paires autorisées. On REMPLACE la garde de la
--     migration 0020 (create or replace) avec la même liste plus cette ligne ; `campaign-state.ts` répète la même table (un test compare).
--  2. campaigns.visual_source_id : la photo choisie APRÈS le lancement. Nulle = la première photo de l'analyse, comme avant. Sans elle,
--     l'écran et la copie d'une campagne montreraient l'ancienne photo. L'appartenance à l'espace est vérifiée par un déclencheur : une
--     clé étrangère simple accepterait la photo d'un autre espace.
--  3. campaigns.modifying_since : une modification est en cours chez Meta. Posée par une écriture gardée par la version AVANT le premier
--     appel, retirée après : deux clics ou deux personnes n'envoient jamais deux modifications en même temps. Au-delà de 5 minutes, le
--     code la considère abandonnée (processus mort).
-- =====================================================================

begin;

alter table public.campaigns
  add column visual_source_id uuid references public.sources(id) on delete set null,
  add column modifying_since timestamptz;

create index campaigns_visual_source_idx on public.campaigns (visual_source_id) where visual_source_id is not null;

create or replace function private.guard_campaign_visual_source()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.visual_source_id is not null and not exists (
    select 1 from public.sources s
     where s.id = new.visual_source_id and s.workspace_id = new.workspace_id and s.type = 'image'
  ) then
    raise exception 'La photo doit être une image du même espace' using errcode = '23514';
  end if;
  return new;
end $$;
revoke all on function private.guard_campaign_visual_source() from public;

create trigger campaigns_guard_visual_source
  before insert or update of visual_source_id, workspace_id on public.campaigns
  for each row execute function private.guard_campaign_visual_source();

create or replace function private.guard_campaign_status()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    if new.status <> 'draft' then
      raise exception 'Une campagne est créée en brouillon' using errcode = '23514';
    end if;
    return new;
  end if;
  if new.status = old.status then
    return new;
  end if;
  if not exists (
    select 1 from (values
      ('draft','publishing'),
      ('publishing','in_review'), ('publishing','error'),
      ('in_review','active'), ('in_review','rejected'), ('in_review','paused'), ('in_review','stopped'),
      ('active','paused'), ('active','in_review'), ('active','ended'), ('active','stopped'),
      ('paused','active'), ('paused','ended'), ('paused','stopped'),
      ('rejected','publishing'), ('rejected','stopped'), ('rejected','in_review'),
      ('stopped','active'),
      ('error','publishing'), ('error','draft'), ('error','in_review'), ('error','active'), ('error','paused')
    ) as allowed(from_status, to_status)
    where allowed.from_status = old.status::text and allowed.to_status = new.status::text
  ) then
    raise exception 'Transition de campagne interdite : % vers %', old.status, new.status using errcode = '23514';
  end if;
  return new;
end $$;

commit;
