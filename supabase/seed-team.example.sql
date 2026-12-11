-- Voeg jezelf toe als eerste beheerder (kleine letters).
-- Daarna voeg je andere mensen toe in het dashboard onder Kanalen > Team.
insert into public.team_members (email, role) values
  ('jouw-adres@voorbeeld.nl', 'beheerder');
