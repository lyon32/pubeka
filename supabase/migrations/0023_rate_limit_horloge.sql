-- TR-SEC-09 : la limite de débit utilise l'heure du serveur d'application (ctx.now()) et non now() de Postgres.
-- Avant : la fenêtre fixe suivait l'horloge de la base, donc un test (ou un appel) à cheval sur une frontière
-- de fenêtre repartait de zéro. p_now vaut now() par défaut ; les droits sont ceux de 0003 (service_role seul).
drop function public.hit_rate_limit(text, int, int);
drop function private.hit_rate_limit(text, int, int);

create function private.hit_rate_limit(p_key text, p_limit int, p_window_s int, p_now timestamptz default now())
returns table (allowed boolean, hits int, retry_after_s int)
language plpgsql security definer set search_path = '' as $$
declare
  w timestamptz;
  n int;
begin
  if p_limit is null or p_limit <= 0 or p_window_s is null or p_window_s <= 0 or p_window_s > 86400 then
    raise exception 'Paramètres de limite invalides' using errcode = '22023';
  end if;
  w := to_timestamp(floor(extract(epoch from p_now) / p_window_s) * p_window_s);
  insert into private.rate_limits as r (bucket_key, window_start, hits) values (p_key, w, 1)
  on conflict (bucket_key, window_start) do update set hits = r.hits + 1
  returning r.hits into n;
  delete from private.rate_limits where bucket_key = p_key and window_start < w;
  return query select n <= p_limit, n,
    greatest(1, ceil(extract(epoch from (w + make_interval(secs => p_window_s) - p_now)))::int);
end $$;

create function public.hit_rate_limit(p_key text, p_limit int, p_window_s int, p_now timestamptz default now())
returns table (allowed boolean, hits int, retry_after_s int)
language sql security invoker set search_path = '' as $$ select * from private.hit_rate_limit(p_key, p_limit, p_window_s, p_now) $$;

revoke all on function private.hit_rate_limit(text, int, int, timestamptz) from public, anon, authenticated;
revoke all on function public.hit_rate_limit(text, int, int, timestamptz)  from public, anon, authenticated;
grant execute on function private.hit_rate_limit(text, int, int, timestamptz) to service_role;
grant execute on function public.hit_rate_limit(text, int, int, timestamptz)  to service_role;
