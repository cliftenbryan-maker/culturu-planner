-- Culturu planner: database, opslag en beveiliging
-- Voer uit met `supabase db push` of plak in de SQL Editor van Supabase.

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------
-- Team: alleen deze e-mailadressen mogen het dashboard gebruiken
-- ---------------------------------------------------------------
create table public.team_members (
  email text primary key check (email = lower(email) and email like '%_@_%'),
  role text not null default 'lid' check (role in ('beheerder','lid')),
  added_at timestamptz not null default now()
);
alter table public.team_members enable row level security;

create or replace function public.is_team()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.team_members
    where email = lower(coalesce(auth.jwt() ->> 'email', ''))
  );
$$;

create or replace function public.is_admin()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.team_members
    where email = lower(coalesce(auth.jwt() ->> 'email', '')) and role = 'beheerder'
  );
$$;

create policy "team leest team" on public.team_members
  for select to authenticated using (public.is_team());
create policy "beheerder voegt toe" on public.team_members
  for insert to authenticated with check (public.is_admin());
create policy "beheerder wijzigt" on public.team_members
  for update to authenticated using (public.is_admin()) with check (public.is_admin());
create policy "beheerder verwijdert" on public.team_members
  for delete to authenticated using (public.is_admin());

-- Er moet altijd minstens één beheerder overblijven
create or replace function public.keep_one_admin()
returns trigger language plpgsql as $$
begin
  if not exists (select 1 from public.team_members where role = 'beheerder') then
    raise exception 'Er moet minstens één beheerder overblijven';
  end if;
  return null;
end $$;
create constraint trigger team_keep_admin after update or delete on public.team_members
  deferrable initially immediate for each row execute function public.keep_one_admin();

-- ---------------------------------------------------------------
-- Posts en per kanaal een "target"
-- ---------------------------------------------------------------
create table public.posts (
  id uuid primary key default gen_random_uuid(),
  title text not null default '',
  body text not null default '',
  -- [{ "path": "postid/bestand.jpg", "type": "image"|"video", "mime": "image/jpeg", "name": "..." }]
  media jsonb not null default '[]'::jsonb,
  created_by uuid default auth.uid(),
  created_by_email text default lower(auth.jwt() ->> 'email'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.post_targets (
  id uuid primary key default gen_random_uuid(),
  post_id uuid not null references public.posts(id) on delete cascade,
  channel text not null check (channel in ('facebook','instagram','tiktok','youtube')),
  enabled boolean not null default true,
  body_override text not null default '',
  yt_title text not null default '',
  scheduled_at timestamptz,
  status text not null default 'concept'
    check (status in ('concept','gepland','bezig','verwerken','gepubliceerd','mislukt')),
  remote_id text,
  remote_url text,
  error text,
  state jsonb not null default '{}'::jsonb,   -- tussenstappen, bv. Instagram-container of TikTok publish_id
  attempts int not null default 0,
  published_at timestamptz,
  updated_at timestamptz not null default now(),
  unique (post_id, channel)
);
create index post_targets_due on public.post_targets (status, scheduled_at);

create table public.publish_log (
  id bigint generated always as identity primary key,
  post_id uuid references public.posts(id) on delete cascade,
  target_id uuid references public.post_targets(id) on delete cascade,
  channel text not null,
  ok boolean not null,
  message text not null default '',
  at timestamptz not null default now()
);

create or replace function public.touch_updated_at()
returns trigger language plpgsql as $$
begin new.updated_at = now(); return new; end $$;

create trigger posts_touch before update on public.posts
  for each row execute function public.touch_updated_at();
create trigger targets_touch before update on public.post_targets
  for each row execute function public.touch_updated_at();

alter table public.posts enable row level security;
alter table public.post_targets enable row level security;
alter table public.publish_log enable row level security;

create policy "team posts" on public.posts
  for all to authenticated using (public.is_team()) with check (public.is_team());
create policy "team targets" on public.post_targets
  for all to authenticated using (public.is_team()) with check (public.is_team());
create policy "team leest log" on public.publish_log
  for select to authenticated using (public.is_team());

-- Het dashboard mag een target dat al bezig of gepubliceerd is niet meer wijzigen
create or replace function public.guard_target_update()
returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' and auth.role() = 'authenticated'
     and old.status in ('bezig','verwerken','gepubliceerd')
     and (new.body_override, new.yt_title, new.scheduled_at, new.enabled, new.status)
         is distinct from (old.body_override, old.yt_title, old.scheduled_at, old.enabled, old.status) then
    raise exception 'Dit kanaal is al bezig of gepubliceerd en kan niet meer worden gewijzigd';
  end if;
  if auth.role() = 'authenticated' and new.status not in ('concept','gepland') then
    raise exception 'Status % kan alleen door de server worden gezet', new.status;
  end if;
  return new;
end $$;
create trigger targets_guard before insert or update on public.post_targets
  for each row execute function public.guard_target_update();

-- ---------------------------------------------------------------
-- Koppelingen met de platforms (tokens). Alleen de server leest dit.
-- ---------------------------------------------------------------
create table public.channel_accounts (
  channel text primary key check (channel in ('facebook','instagram','tiktok','youtube')),
  account_id text not null,          -- pagina-id, IG-gebruiker-id, TikTok open_id, YouTube-kanaal-id
  account_name text not null default '',
  access_token text not null,
  refresh_token text,
  expires_at timestamptz,
  extra jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table public.channel_accounts enable row level security;
-- Bewust geen policies: dashboard kan tokens nooit lezen.

create table public.oauth_states (
  state text primary key,
  provider text not null,
  created_at timestamptz not null default now()
);
alter table public.oauth_states enable row level security;

-- Wat het dashboard wél mag zien over de koppelingen
create or replace function public.channel_status()
returns table (channel text, account_name text, expires_at timestamptz, updated_at timestamptz)
language sql stable security definer set search_path = public as $$
  select channel, account_name, expires_at, updated_at
  from public.channel_accounts where public.is_team();
$$;

-- ---------------------------------------------------------------
-- Wachtrij: claim targets die aan de beurt zijn (veilig bij gelijktijdige runs)
-- ---------------------------------------------------------------
create or replace function public.claim_due_targets(max_items int default 3)
returns setof public.post_targets
language plpgsql security definer set search_path = public as $$
begin
  -- Vastgelopen targets (server onderbroken) na 15 minuten als mislukt markeren
  update public.post_targets
     set status = 'mislukt', error = 'Time-out tijdens publiceren'
   where status = 'bezig' and updated_at < now() - interval '15 minutes';

  return query
  update public.post_targets t
     set status = 'bezig', attempts = t.attempts + 1
   where t.id in (
     select id from public.post_targets
      where enabled
        and ((status = 'gepland' and scheduled_at <= now())
          or (status = 'verwerken' and updated_at < now() - interval '45 seconds'))
      order by scheduled_at
      limit max_items
      for update skip locked)
  returning t.*;
end $$;
revoke all on function public.claim_due_targets(int) from public, anon, authenticated;

-- ---------------------------------------------------------------
-- Opslag voor foto's en video's. Publiek leesbaar: Instagram en
-- Facebook halen media op via een openbare link.
-- ---------------------------------------------------------------
insert into storage.buckets (id, name, public)
values ('media', 'media', true)
on conflict (id) do nothing;

create policy "team uploadt media" on storage.objects
  for insert to authenticated with check (bucket_id = 'media' and public.is_team());
create policy "team wijzigt media" on storage.objects
  for update to authenticated using (bucket_id = 'media' and public.is_team());
create policy "team verwijdert media" on storage.objects
  for delete to authenticated using (bucket_id = 'media' and public.is_team());

-- Live bijwerken in het dashboard
alter publication supabase_realtime add table public.posts, public.post_targets;
