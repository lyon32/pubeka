-- =====================================================================
-- Pubeka — données de développement local (`supabase db reset`).
-- Jamais appliqué en production. Formules, fournisseurs et réglages : migration 0001 (§18).
-- Les 54 pays d'Afrique (monnaie et fuseau par défaut) viennent de la migration 0012 : ils sont donc aussi en production
-- et il n'y a plus rien à semer ici. Les taux de change ne sont PAS inventés : la tâche planifiée les écrit (S15b).
-- =====================================================================


-- =====================================================================
-- Modèles d'ESSAI (S23) : pour montrer chaque état d'une génération en local sans rien dépenser.
-- Ils sont FICTIFS : aucun vrai nom commercial, aucun vrai point d'accès. L'endpoint `fake/essai-…` n'est compris que du faux
-- fournisseur (`packages/media/src/fake/scenarios.ts`), actif sous `pnpm dev` ou avec PUBEKA_FAKE_MEDIA_AUTO=1 ; ailleurs ces
-- modèles ne produiraient rien. Ce fichier n'est lu que par `supabase db reset` (config.toml, [db.seed]) : jamais par
-- les déploiements, qui ne font que `supabase db push` des migrations. Rejouable sans effet : chaque ligne se remplace.
--   A  réussite échelonnée : un visuel à 2 s, 4 s, 6 s…
--   B  un visuel sur trois échoue (génération partielle, crédit rendu)
--   C  tout est refusé (contenu refusé par le fournisseur)
--   D  un visuel sur trois est refusé
--   E  reste en file : sert à la bascule (attente 10 s, secours A) et à l'annulation
--   F  la position dans la file décroît (3, 2, 1), puis en cours, puis livré en quelques secondes (TR-PRF-07)
--   Détourage : se termine seul
-- =====================================================================
insert into public.media_models
  (id, provider_code, endpoint, capabilities, display_name, card, max_references, aspect_ratios, status, recommended_for, sort_order)
values
  ('fal:essai-a', 'fal', 'fake/essai-reussite-echelonnee', '{c1_text_to_image,c2_reference_to_image,c3_edit}',
   'Modèle d''essai A', '{"fr":{"for":"Essai : tout réussit, un visuel à la fois","pros":["Réussite échelonnée"],"cons":["Modèle fictif"]},"en":{"for":"Test: everything succeeds, one visual at a time","pros":["Staggered success"],"cons":["Fictional model"]}}',
   4, '{1:1,4:5,9:16}', 'active', '{text}', 10),
  ('fal:essai-b', 'fal', 'fake/essai-un-sur-trois-echoue', '{c1_text_to_image,c2_reference_to_image,c3_edit}',
   'Modèle d''essai B', '{"fr":{"for":"Essai : un visuel sur trois échoue","pros":["Génération partielle"],"cons":["Modèle fictif"]},"en":{"for":"Test: one visual in three fails","pros":["Partial generation"],"cons":["Fictional model"]}}',
   4, '{1:1,4:5,9:16}', 'active', '{product}', 20),
  ('fal:essai-c', 'fal', 'fake/essai-tout-refuse', '{c1_text_to_image,c2_reference_to_image,c3_edit}',
   'Modèle d''essai C', '{"fr":{"for":"Essai : tout est refusé","pros":["Refus du fournisseur"],"cons":["Modèle fictif"]},"en":{"for":"Test: everything is refused","pros":["Provider refusal"],"cons":["Fictional model"]}}',
   4, '{1:1,4:5,9:16}', 'active', '{edit}', 30),
  ('fal:essai-d', 'fal', 'fake/essai-un-sur-trois-refuse', '{c1_text_to_image,c2_reference_to_image,c3_edit}',
   'Modèle d''essai D', '{"fr":{"for":"Essai : un visuel sur trois est refusé","pros":["Refus partiel"],"cons":["Modèle fictif"]},"en":{"for":"Test: one visual in three is refused","pros":["Partial refusal"],"cons":["Fictional model"]}}',
   4, '{1:1,4:5,9:16}', 'active', '{}', 40),
  ('higgsfield:essai-e', 'higgsfield', 'fake/essai-reste-en-file', '{c1_text_to_image,c2_reference_to_image,c3_edit}',
   'Modèle d''essai E', '{"fr":{"for":"Essai : reste en file, propose le secours","pros":["Bascule et annulation"],"cons":["Modèle fictif"]},"en":{"for":"Test: stays queued, offers the fallback","pros":["Fallback and cancel"],"cons":["Fictional model"]}}',
   4, '{1:1,4:5,9:16}', 'active', '{}', 50),
  ('fal:essai-f', 'fal', 'fake/essai-position-file', '{c1_text_to_image,c2_reference_to_image,c3_edit}',
   'Modèle d''essai F', '{"fr":{"for":"Essai : la position dans la file baisse puis tout réussit","pros":["Position dans la file"],"cons":["Modèle fictif"]},"en":{"for":"Test: the queue position goes down, then everything succeeds","pros":["Queue position"],"cons":["Fictional model"]}}',
   4, '{1:1,4:5,9:16}', 'active', '{}', 60),
  ('fal:essai-detourage', 'fal', 'fake/essai-detourage', '{cutout}',
   'Modèle d''essai de détourage', '{}',
   0, '{}', 'active', '{}', 900)
on conflict (id) do update set
  provider_code = excluded.provider_code, endpoint = excluded.endpoint, capabilities = excluded.capabilities,
  display_name = excluded.display_name, card = excluded.card, max_references = excluded.max_references,
  aspect_ratios = excluded.aspect_ratios, status = excluded.status, recommended_for = excluded.recommended_for,
  sort_order = excluded.sort_order;

-- Niveaux : standard 2 crédits, high 4 crédits (une image par envoi : un envoi par visuel). Coûts fictifs.
insert into public.model_quality_levels
  (model_id, level, provider_params, unit, cost_usd, min_margin, min_credits, credits, est_seconds)
select m.id, l.level::public.quality_level,
       '{"promptField":"prompt","referenceField":"image_urls","negativePromptField":"negative_prompt","imagesPerRequest":1,"body":{}}'::jsonb,
       'image', l.cost_usd, 0.3, 1, l.credits, l.est_seconds
  from public.media_models m
 cross join (values ('standard', 0.01, 2, 8), ('high', 0.02, 4, 15)) as l(level, cost_usd, credits, est_seconds)
 where m.id in ('fal:essai-a', 'fal:essai-b', 'fal:essai-c', 'fal:essai-d', 'higgsfield:essai-e', 'fal:essai-f')
on conflict (model_id, level) do update set
  provider_params = excluded.provider_params, unit = excluded.unit, cost_usd = excluded.cost_usd,
  min_margin = excluded.min_margin, min_credits = excluded.min_credits, credits = excluded.credits,
  est_seconds = excluded.est_seconds;

insert into public.model_quality_levels
  (model_id, level, provider_params, unit, cost_usd, min_margin, min_credits, credits, est_seconds)
values
  ('fal:essai-detourage', 'standard', '{"imageField":"image_url","body":{}}'::jsonb, 'image', 0.005, 0.3, 1, 1, 5)
on conflict (model_id, level) do update set
  provider_params = excluded.provider_params, unit = excluded.unit, cost_usd = excluded.cost_usd,
  min_margin = excluded.min_margin, min_credits = excluded.min_credits, credits = excluded.credits,
  est_seconds = excluded.est_seconds;

-- Routage : le modèle E est le principal, A le secours ; la bascule est proposée après 10 s en file (le minimum que la table
-- accepte : max_wait_seconds between 10 and 600). Production : 60 s par défaut, réglé hors de ce fichier.
insert into public.routing_rules (capability, primary_model_id, fallback_model_id, max_wait_seconds, active)
values
  ('c1_text_to_image', 'higgsfield:essai-e', 'fal:essai-a', 10, true),
  ('c2_reference_to_image', 'higgsfield:essai-e', 'fal:essai-a', 10, true),
  ('c3_edit', 'higgsfield:essai-e', 'fal:essai-a', 10, true),
  ('cutout', 'fal:essai-detourage', null, 60, true)
on conflict (capability) do update set
  primary_model_id = excluded.primary_model_id, fallback_model_id = excluded.fallback_model_id,
  max_wait_seconds = excluded.max_wait_seconds, active = excluded.active;
