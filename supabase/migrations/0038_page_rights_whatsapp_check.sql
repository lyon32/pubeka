-- =====================================================================
-- Pubeka — migration 0038 : droit de publicité d'une Page, et WhatsApp « jamais lu » distinct de « non relié »
-- Décision de la personne (29/12/2026), après lecture du vrai Meta Ads : c'est le COMPTE publicitaire qui paie la publicité, une Page ne paie
-- jamais ; mais l'utilisateur a, sur chaque Page, des tâches (`tasks` de me/accounts) dont une seule — ADVERTISE, PROFILE_PLUS_ADVERTISE,
-- PROFILE_PLUS_FULL_CONTROL ou MANAGE — permet de faire de la publicité avec elle.
--  A. pages.can_advertise : vrai / faux tel que Meta l'a dit à la dernière synchronisation ; null = inconnu (Meta n'a pas rendu `tasks`,
--     ou jamais lu). Seul « faux » bloque (activation, publication) ; jamais « null ». Écrite seulement par le serveur.
--  B. pages.whatsapp_checked_at : date de la dernière lecture RÉUSSIE du lien WhatsApp de la Page (null = jamais lu). `whatsapp_linked`
--     garde sa dernière valeur lue quand une lecture échoue ; cette date dit si cette valeur vient d'une vraie lecture ou du défaut (faux).
-- Aucune ancienne migration n'est modifiée ; le grant de colonnes de 0001 ne laisse au client que la langue et le ton : lecture seule.
-- =====================================================================

begin;

alter table public.pages
  add column can_advertise boolean,
  add column whatsapp_checked_at timestamptz;

commit;
