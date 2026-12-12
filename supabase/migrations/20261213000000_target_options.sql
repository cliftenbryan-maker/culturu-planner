-- Instellingen per kanaal (o.a. TikTok: privacy, reacties/duet/stitch, commerciële melding)
alter table public.post_targets add column if not exists options jsonb not null default '{}'::jsonb;

create or replace function public.guard_target_update()
returns trigger language plpgsql set search_path = public as $$
begin
  if tg_op = 'UPDATE' and auth.role() = 'authenticated'
     and old.status in ('bezig','verwerken','gepubliceerd')
     and (new.body_override, new.yt_title, new.scheduled_at, new.enabled, new.status, new.options)
         is distinct from (old.body_override, old.yt_title, old.scheduled_at, old.enabled, old.status, old.options) then
    raise exception 'Dit kanaal is al bezig of gepubliceerd en kan niet meer worden gewijzigd';
  end if;
  if auth.role() = 'authenticated' and new.status not in ('concept','gepland') then
    raise exception 'Status % kan alleen door de server worden gezet', new.status;
  end if;
  return new;
end $$;
