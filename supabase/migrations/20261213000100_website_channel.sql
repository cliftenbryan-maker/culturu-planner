-- Extra kanaal: artikelen op culturu.com (WordPress)
alter table public.post_targets drop constraint post_targets_channel_check;
alter table public.post_targets add constraint post_targets_channel_check
  check (channel in ('facebook','instagram','tiktok','youtube','website'));
alter table public.channel_accounts drop constraint channel_accounts_channel_check;
alter table public.channel_accounts add constraint channel_accounts_channel_check
  check (channel in ('facebook','instagram','tiktok','youtube','website'));
