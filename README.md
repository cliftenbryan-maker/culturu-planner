# Culturu planner

Een eigen social media planner voor Culturu. Je zet posts met tekst, foto's en video's klaar en plant ze per kanaal op een eigen tijdstip in. De server publiceert ze daarna automatisch op **Facebook, Instagram, TikTok en YouTube**, ook als niemand het dashboard open heeft.

## Hoe het werkt

```
Dashboard (web/)  ──►  Supabase
                         ├─ Database: posts, kanalen per post, team, log
                         ├─ Opslag: bucket "media" (foto's en video's)
                         ├─ Inloggen: inloglink per e-mail
                         ├─ pg_cron: roept elke minuut publish-due aan
                         └─ Edge Functions
                              ├─ publish-due  → publiceert wat aan de beurt is
                              └─ connect      → koppelt Meta, TikTok en YouTube (OAuth)
```

- **Team.** Alleen e-mailadressen in de tabel `team_members` kunnen inloggen en iets zien. Een **lid** maakt posts, plant ze in en publiceert ze. Een **beheerder** kan daarnaast mensen toevoegen of verwijderen en kanalen koppelen. Dat doe je in het dashboard onder *Kanalen > Team*.
- **Status per kanaal:** concept → gepland → bezig → (verwerken) → gepubliceerd of mislukt. Een post die mislukt is, kun je in het dashboard opnieuw proberen.
- **Tokens** van de platforms staan in `channel_accounts`. Die tabel is niet leesbaar vanuit het dashboard, alleen voor de server.

## Huidige installatie

- Supabase-project: **culturu-planner** (`qnmxfymikxwlpwcyfihz`, Frankfurt)
- Database, opslag, functies en planner (elke minuut) zijn al geïnstalleerd.
- `web/config.js` is al ingevuld.
- Dashboard: https://culturu-planner.cliftenbryan.workers.dev (Cloudflare Workers, statische bestanden uit `web/` via `wrangler.jsonc`; elke push naar `main` zet het online). Netlify is niet meer in gebruik (gratis deploylimiet).

## Mappen

| Pad | Inhoud |
|---|---|
| `supabase/migrations/` | Tabellen, beveiliging (RLS), opslag, wachtrij |
| `supabase/functions/publish-due/` | De planner die publiceert |
| `supabase/functions/connect/` | Kanalen koppelen via OAuth |
| `supabase/functions/_shared/adapters.ts` | De koppeling per platform |
| `web/` | Het dashboard (statische pagina) |

---

## Installatie, stap voor stap

### 1. Supabase-project

1. Maak een project aan op [supabase.com](https://supabase.com). Kies als regio **Frankfurt (eu-central-1)**, dicht bij Nederland.
2. Installeer de [Supabase CLI](https://supabase.com/docs/guides/cli) en koppel deze map:
   ```bash
   supabase login
   supabase link --project-ref <PROJECT-REF>
   supabase db push
   ```
3. Zet jezelf in het team als beheerder. Pas `supabase/seed-team.example.sql` aan en voer het uit in de **SQL Editor**. Daarna voeg je andere mensen toe in het dashboard.

### 2. Inloggen instellen

Ga in Supabase naar **Authentication > URL Configuration**:
- **Site URL:** het adres van je dashboard (zie stap 5)
- **Redirect URLs:** hetzelfde adres

Let op: de ingebouwde e-mail van Supabase verstuurt maar een paar berichten per uur. Stel bij meer gebruikers je eigen SMTP in onder **Authentication > Emails**, bijvoorbeeld via je mailprovider.

### 3. Geheimen (secrets) instellen

```bash
supabase secrets set \
  DASHBOARD_URL=https://jouw-dashboard-adres/ \
  META_APP_ID=... META_APP_SECRET=... \
  TIKTOK_CLIENT_KEY=... TIKTOK_CLIENT_SECRET=... \
  GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=...
```

Optioneel:

| Variabele | Standaard | Betekenis |
|---|---|---|
| `META_CONFIG_ID` | – | Configuratie-ID bij *Facebook Login for Business* (verplicht bij dat type login) |
| `WP_USER` | – | WordPress-gebruikersnaam voor culturu.com (moet berichten mogen publiceren) |
| `WP_APP_PASSWORD` | – | Applicatiewachtwoord uit WordPress (Gebruikers → Profiel → Applicatiewachtwoorden) |
| `WP_URL` | `https://www.culturu.com` | Adres van de WordPress-site |
| `META_PAGE_ID` | eerste pagina | Welke Facebook-pagina, als je account er meer beheert |
| `META_GRAPH_VERSION` | `v26.0` | Versie van de Meta Graph API |
| `TIKTOK_PRIVACY` | `SELF_ONLY` | Zet op `PUBLIC_TO_EVERYONE` zodra de TikTok-app geaudit is |
| `YOUTUBE_PRIVACY` | `private` | Zet op `public` zodra de Google-app geverifieerd is |
| `YOUTUBE_CATEGORY_ID` | `22` | YouTube-categorie |
| `DASHBOARD_ORIGIN` | `*` | Alleen dit adres mag de koppelfunctie aanroepen |
| `MAX_PER_RUN` | `3` | Aantal posts per minuut |

Je kunt de functies al deployen voordat je de sleutels van alle platforms hebt. Een kanaal zonder sleutels geeft dan pas een fout als je het probeert te koppelen.

### 4. Functies deployen en planner starten

```bash
supabase functions deploy publish-due --no-verify-jwt
supabase functions deploy connect --no-verify-jwt
```

De planner wordt door de migratie `20261211000100_cron_planner.sql` ingesteld. Het geheim tussen pg_cron en de functie wordt automatisch gemaakt en staat alleen in Vault. Gebruik je een ander Supabase-project, pas dan de URL in die migratie aan.

### 5. Dashboard online zetten

1. Vul `web/config.js` in met je **Project URL** en de **anon** of **publishable** sleutel (Project Settings > API). Die sleutel mag openbaar zijn.
2. Zet de map `web/` online bij een gratis statische host, bijvoorbeeld:
   - **Cloudflare** (aanbevolen, gratis zonder deploylimiet): Workers & Pages > Create application > From Git repository. `wrangler.jsonc` regelt de rest.
   - **Netlify** kan ook, maar het gratis plan staat maar ca. 20 deploys per maand toe.
3. Vul het adres in bij stap 2 (Site URL) en bij `DASHBOARD_URL`.

Op je telefoon kun je het dashboard via "Zet op beginscherm" als app gebruiken.

---

## Platforms koppelen

Bij elk platform maak je een ontwikkelaarsapp aan en vul je dit **redirect-adres** in:

```
https://<PROJECT-REF>.supabase.co/functions/v1/connect/callback/meta
https://<PROJECT-REF>.supabase.co/functions/v1/connect/callback/tiktok
https://<PROJECT-REF>.supabase.co/functions/v1/connect/callback/youtube
```

Daarna klik je als beheerder in het dashboard op **Kanalen > Koppelen**.

### Facebook en Instagram (Meta)
- Maak een app aan op [developers.facebook.com](https://developers.facebook.com) en voeg *Facebook Login for Business* toe.
- Instagram moet een **zakelijk of creator-account** zijn dat gekoppeld is aan de Facebook-pagina van Culturu.
- Gebruikte rechten: `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`, `instagram_basic`, `instagram_content_publish`, `business_management`.
- Zolang de app in ontwikkelmodus staat, werkt hij alleen voor mensen met een rol in de app. Daarna vraag je **App Review** en **zakelijke verificatie** aan.
- Eén keer koppelen is genoeg voor zowel Facebook als Instagram.

### TikTok
- Maak een app aan op [developers.tiktok.com](https://developers.tiktok.com) met **Login Kit** en de **Content Posting API** (Direct Post).
- Gebruikte rechten: `user.info.basic`, `video.publish`.
- Zonder **audit** door TikTok worden posts alleen privé geplaatst. Laat `TIKTOK_PRIVACY` daarom op `SELF_ONLY` staan totdat de audit rond is.
- Een TikTok-token is een dag geldig. De server vernieuwt het automatisch.

### YouTube
- Maak een project aan in [Google Cloud Console](https://console.cloud.google.com), zet **YouTube Data API v3** aan en maak een OAuth-client van het type *Web application*.
- Gebruikte rechten: `youtube.upload`, `youtube.readonly`.
- Zonder verificatie of audit blijven uploads via de API **privé**. Standaard kun je maximaal ongeveer 100 video's per dag uploaden.

---

## Beperkingen en tips

- **Videogrootte.** Bij TikTok en YouTube haalt de server de video eerst binnen en stuurt hem dan door. Edge Functions hebben een tijd- en geheugenlimiet, dus houd video's bij voorkeur onder ongeveer 100 MB. Het gratis Supabase-abonnement heeft bovendien een maximale bestandsgrootte voor uploads (standaard 50 MB). Bij grotere video's is een betaald abonnement nodig, of een aparte uploadserver.
- **Instagram en Facebook** halen de media zelf op via de openbare link in de bucket `media`. Die bucket is daarom openbaar. Zet er dus niets vertrouwelijks in.
- **Instagram:** maximaal 10 foto's of video's per carrousel.
- **Facebook:** bij een video wordt alleen de eerste video geplaatst, zonder de foto's.
- **Fouten bekijken:** in het dashboard, onderaan een post, of met
  `select * from publish_log order by at desc limit 20;`
- **Planner controleren:** `select * from cron.job_run_details order by start_time desc limit 10;`

## Nog te testen met echte accounts

De koppelingen zijn geschreven volgens de documentatie van Meta, TikTok en Google, maar konden nog niet getest worden zonder echte ontwikkelaarsapps. Test daarom elk kanaal eerst met een privé- of testpost.
