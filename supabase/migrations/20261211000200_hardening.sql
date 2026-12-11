-- Beveiligingsadvies van Supabase opvolgen
alter function public.keep_one_admin() set search_path = public;
alter function public.touch_updated_at() set search_path = public;
alter function public.guard_target_update() set search_path = public;
revoke execute on function public.is_team() from public, anon;
revoke execute on function public.is_admin() from public, anon;
revoke execute on function public.channel_status() from public, anon;
grant execute on function public.is_team() to authenticated;
grant execute on function public.is_admin() to authenticated;
grant execute on function public.channel_status() to authenticated;
