// Kanalen koppelen via OAuth.
//   POST  /connect            { provider: "meta" | "tiktok" | "youtube" }  (alleen beheerders)
//         -> { url }  waar het dashboard naartoe stuurt
//   POST  /connect            { action: "tiktok-creator" }  (teamleden) -> TikTok-accountgegevens
//   POST  /connect            { action: "wp-categories" }   (teamleden) -> rubrieken van culturu.com
//   POST  /connect            { provider: "website" }  (beheerders) -> test WordPress-inlog en slaat op
//   GET   /connect/callback/<provider>?code=..&state=..
//         -> slaat tokens op en stuurt terug naar het dashboard

import { tiktokCreatorInfo, wpCategories, wpCheck } from "../_shared/adapters.ts";
import { admin, env, getJson, GRAPH, GRAPH_VERSION, postForm, randomState, saveAccount, SUPABASE_URL } from "../_shared/common.ts";

const PROVIDERS = ["meta", "tiktok", "youtube"] as const;
type Provider = typeof PROVIDERS[number];

const cors = {
  "Access-Control-Allow-Origin": Deno.env.get("DASHBOARD_ORIGIN") ?? "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};
const redirectUri = (p: Provider) => `${SUPABASE_URL}/functions/v1/connect/callback/${p}`;
const back = (q: Record<string, string>) =>
  Response.redirect(`${env("DASHBOARD_URL")}?${new URLSearchParams(q)}#kanalen`, 302);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const url = new URL(req.url);
  const sb = admin();

  // ---------- Start: alleen voor ingelogde teamleden
  if (req.method === "POST") {
    try {
      const jwt = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
      const { data: u } = await sb.auth.getUser(jwt);
      const email = u?.user?.email?.toLowerCase();
      if (!email) throw new Error("Niet ingelogd");
      const { data: member } = await sb.from("team_members").select("role").eq("email", email).maybeSingle();
      if (!member) throw new Error("Je hoort niet bij het team");
      const body = await req.json();
      if (body.action === "tiktok-creator") {
        return Response.json(await tiktokCreatorInfo(sb), { headers: cors });
      }
      if (body.action === "wp-categories") {
        return Response.json(await wpCategories(), { headers: cors });
      }
      if (member.role !== "beheerder") throw new Error("Alleen beheerders kunnen kanalen koppelen");

      const { provider } = body;
      if (provider === "website") {
        const me = await wpCheck();
        await saveAccount(sb, { channel: "website", account_id: me.id, account_name: me.name, access_token: "", refresh_token: null, expires_at: null });
        return Response.json({ linked: `Website (${me.name})` }, { headers: cors });
      }
      if (!PROVIDERS.includes(provider)) throw new Error("Onbekend platform");
      const state = randomState();
      await sb.from("oauth_states").delete().lt("created_at", new Date(Date.now() - 3600_000).toISOString());
      await sb.from("oauth_states").insert({ state, provider });
      return Response.json({ url: authorizeUrl(provider, state) }, { headers: cors });
    } catch (e) {
      return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400, headers: cors });
    }
  }

  // ---------- Callback van het platform
  const m = url.pathname.match(/\/callback\/(meta|tiktok|youtube)\/?$/);
  if (req.method === "GET" && m) {
    const provider = m[1] as Provider;
    try {
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      if (!code || !state) throw new Error(url.searchParams.get("error_description") ?? url.searchParams.get("error") ?? "Geen code ontvangen");
      const { data: row } = await sb.from("oauth_states").delete().eq("state", state).eq("provider", provider).select().maybeSingle();
      if (!row || Date.now() - new Date(row.created_at).getTime() > 3600_000) throw new Error("Ongeldige of verlopen aanvraag, probeer opnieuw");

      const names = await handlers[provider](sb, code);
      return back({ gekoppeld: names.join(", ") });
    } catch (e) {
      return back({ koppelfout: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
    }
  }
  return new Response("Niet gevonden", { status: 404, headers: cors });
});

function authorizeUrl(p: Provider, state: string): string {
  if (p === "meta") {
    // Facebook Login for Business werkt met een configuratie (META_CONFIG_ID);
    // gewone Facebook Login met een lijst rechten (scope).
    const configId = Deno.env.get("META_CONFIG_ID");
    const q: Record<string, string> = { client_id: env("META_APP_ID"), redirect_uri: redirectUri(p), state, response_type: "code" };
    if (configId) q.config_id = configId;
    else q.scope = [
      "pages_show_list", "pages_read_engagement", "pages_manage_posts",
      "instagram_basic", "instagram_content_publish", "business_management",
    ].join(",");
    return `https://www.facebook.com/${GRAPH_VERSION}/dialog/oauth?` + new URLSearchParams(q);
  }
  if (p === "tiktok") {
    return "https://www.tiktok.com/v2/auth/authorize/?" + new URLSearchParams({
      client_key: env("TIKTOK_CLIENT_KEY"), redirect_uri: redirectUri(p), state,
      response_type: "code", scope: "user.info.basic,video.publish",
    });
  }
  return "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
    client_id: env("GOOGLE_CLIENT_ID"), redirect_uri: redirectUri(p), state, response_type: "code",
    scope: "https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly",
    access_type: "offline", prompt: "consent", include_granted_scopes: "true",
  });
}

type Handler = (sb: ReturnType<typeof admin>, code: string) => Promise<string[]>;
const handlers: Record<Provider, Handler> = {
  // Facebook-pagina + gekoppeld Instagram-account. Paginatokens van een langlevend
  // gebruikerstoken verlopen niet, zolang niemand het wachtwoord of de rechten wijzigt.
  async meta(sb, code) {
    const appId = env("META_APP_ID"), secret = env("META_APP_SECRET");
    const short = await getJson(`${GRAPH}/oauth/access_token?` + new URLSearchParams({
      client_id: appId, client_secret: secret, redirect_uri: redirectUri("meta"), code,
    }));
    const long = await getJson(`${GRAPH}/oauth/access_token?` + new URLSearchParams({
      grant_type: "fb_exchange_token", client_id: appId, client_secret: secret, fb_exchange_token: short.access_token,
    }));
    const pages = await getJson(`${GRAPH}/me/accounts?` + new URLSearchParams({
      fields: "id,name,access_token,instagram_business_account{id,username}", access_token: long.access_token, limit: "100",
    }));
    const want = Deno.env.get("META_PAGE_ID");
    const page = (pages.data ?? []).find((p: any) => !want || p.id === want);
    if (!page) throw new Error(want ? `Pagina ${want} niet gevonden bij dit account` : "Geen Facebook-pagina gevonden; kies de pagina bij het inloggen");

    await saveAccount(sb, { channel: "facebook", account_id: page.id, account_name: page.name, access_token: page.access_token, refresh_token: null, expires_at: null });
    const out = [`Facebook (${page.name})`];
    const ig = page.instagram_business_account;
    if (ig?.id) {
      await saveAccount(sb, { channel: "instagram", account_id: ig.id, account_name: ig.username ?? "", access_token: page.access_token, refresh_token: null, expires_at: null, extra: { page_id: page.id } });
      out.push(`Instagram (@${ig.username ?? ig.id})`);
    }
    return out;
  },

  async tiktok(sb, code) {
    const r = await postForm("https://open.tiktokapis.com/v2/oauth/token/", {
      client_key: env("TIKTOK_CLIENT_KEY"), client_secret: env("TIKTOK_CLIENT_SECRET"),
      code, grant_type: "authorization_code", redirect_uri: redirectUri("tiktok"),
    });
    let name = "";
    try {
      const u = await getJson("https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name", { Authorization: `Bearer ${r.access_token}` });
      name = u?.data?.user?.display_name ?? "";
    } catch { /* naam is optioneel */ }
    await saveAccount(sb, {
      channel: "tiktok", account_id: r.open_id, account_name: name, access_token: r.access_token,
      refresh_token: r.refresh_token, expires_at: new Date(Date.now() + (r.expires_in ?? 86400) * 1000).toISOString(),
    });
    return [`TikTok${name ? ` (${name})` : ""}`];
  },

  async youtube(sb, code) {
    const r = await postForm("https://oauth2.googleapis.com/token", {
      client_id: env("GOOGLE_CLIENT_ID"), client_secret: env("GOOGLE_CLIENT_SECRET"),
      code, grant_type: "authorization_code", redirect_uri: redirectUri("youtube"),
    });
    if (!r.refresh_token) throw new Error("Google gaf geen refresh token; trek de toegang in bij je Google-account en probeer opnieuw");
    const ch = await getJson("https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true", { Authorization: `Bearer ${r.access_token}` });
    const c = ch.items?.[0];
    if (!c) throw new Error("Geen YouTube-kanaal gevonden bij dit Google-account");
    await saveAccount(sb, {
      channel: "youtube", account_id: c.id, account_name: c.snippet?.title ?? "", access_token: r.access_token,
      refresh_token: r.refresh_token, expires_at: new Date(Date.now() + (r.expires_in ?? 3600) * 1000).toISOString(),
    });
    return [`YouTube (${c.snippet?.title ?? c.id})`];
  },
};
