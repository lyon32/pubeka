-- =====================================================================
-- Pubeka — migration 0037 : Pubeka ne choisit un compte publicitaire d'office QUE LA PREMIÈRE FOIS
-- Décision de la personne (29/12/2026) : « Oui, il choisit » le premier compte, mais si le compte choisi disparaît chez Meta, Pubeka n'en
-- prend jamais un autre : aucun compte actif, « Choisis ton compte publicitaire », publication bloquée jusqu'au choix du client.
-- Problème : un compte disparu et sans campagne est SUPPRIMÉ (sync.ts) ; à la synchronisation suivante l'espace paraît neuf et le seul compte
-- qui apparaît serait choisi en silence. Il faut donc se souvenir, hors de la table des comptes, que l'espace en a déjà connu un.
--  A. workspaces.ad_account_known_at : date à laquelle une synchronisation a rendu un compte pour la première fois (null = jamais). Écrite
--     seulement par le serveur (le grant de colonnes de 0001 ne permet au client de modifier que `name`), une seule fois (la
--     synchronisation la pose par « update … where ad_account_known_at is null », donc sans course entre deux synchronisations).
--  B. Reprise de l'existant : tout espace qui a déjà un compte publicitaire est marqué connu.
-- Aucune ancienne migration n'est modifiée.
-- =====================================================================

begin;

alter table public.workspaces add column ad_account_known_at timestamptz;

update public.workspaces w
   set ad_account_known_at = now()
 where exists (select 1 from public.ad_accounts a where a.workspace_id = w.id);

commit;
