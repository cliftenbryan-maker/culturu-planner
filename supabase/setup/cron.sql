-- Culturu planner: planner elke minuut laten draaien.
-- Voer dit EENMALIG uit in de SQL Editor van Supabase, NA het deployen van de functies.
-- Vervang de twee waarden tussen <...>.

create extension if not exists pg_cron;
create extension if not exists pg_net;

select vault.create_secret('https://<PROJECT-REF>.supabase.co', 'planner_project_url');
select vault.create_secret('<ZELFDE WAARDE ALS CRON_SECRET>', 'planner_cron_secret');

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
