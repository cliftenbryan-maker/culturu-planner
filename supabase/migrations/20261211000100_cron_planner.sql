-- Planner elke minuut laten draaien via pg_cron.
-- Het geheim wordt automatisch gemaakt en alleen in Vault bewaard.
-- Let op: bij een ander Supabase-project de URL hieronder aanpassen.
create extension if not exists pg_cron;
create extension if not exists pg_net;

select vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'planner_cron_secret');
select vault.create_secret('https://qnmxfymikxwlpwcyfihz.supabase.co', 'planner_project_url');

create or replace function public.verify_cron_secret(secret text)
returns boolean language sql stable security definer set search_path = public, vault as $$
  select exists (select 1 from vault.decrypted_secrets d
                 where d.name = 'planner_cron_secret' and d.decrypted_secret = verify_cron_secret.secret);
$$;
revoke all on function public.verify_cron_secret(text) from public, anon, authenticated;
grant execute on function public.verify_cron_secret(text) to service_role;

select cron.schedule(
  'culturu-publish-due',
  '* * * * *',
  $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'planner_project_url') || '/functions/v1/publish-due',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'planner_cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 5000
  );
  $$
);

-- Controleren:   select * from cron.job_run_details order by start_time desc limit 10;
-- Stoppen:       select cron.unschedule('culturu-publish-due');
