// Per kanaal: hoe een post echt wordt gepubliceerd.
// Elke adapter geeft één van deze uitkomsten terug:
//   { done: true, remoteId, remoteUrl? }      -> gepubliceerd
//   { done: false, state }                     -> platform verwerkt nog; volgende run kijkt opnieuw
// Bij een fout gooit de adapter een Error met een leesbare melding.

import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import {
  Account, Channel, downloadMedia, env, getAccount, getJson, GRAPH, GRAPH_VIDEO,
  postForm, publicMediaUrl, readJson, saveAccount,
} from "./common.ts";

export interface MediaItem { path: string; type: "image" | "video"; mime?: string; name?: string }
export interface Job {
  post: { id: string; title: string; body: string; media: MediaItem[] };
  target: { id: string; channel: Channel; body_override: string; yt_title: string; state: Record<string, any>; options?: Record<string, any> };
  text: string;
}
export type Outcome =
  | { done: true; remoteId: string; remoteUrl?: string }
  | { done: false; state: Record<string, any> };

type Adapter = (sb: SupabaseClient, job: Job) => Promise<Outcome>;

// ------------------------------------------------------------------ Facebook
const facebook: Adapter = async (sb, job) => {
  const acc = await getAccount(sb, "facebook");
  const page = acc.account_id, token = acc.access_token;
  const images = job.post.media.filter((m) => m.type === "image");
  const video = job.post.media.find((m) => m.type === "video");

  if (video) {
    const r = await postForm(`${GRAPH_VIDEO}/${page}/videos`, {
      file_url: publicMediaUrl(video.path), description: job.text, access_token: token,
    });
    return { done: true, remoteId: r.id, remoteUrl: `https://www.facebook.com/${page}/videos/${r.id}` };
  }
  if (images.length === 1) {
    const r = await postForm(`${GRAPH}/${page}/photos`, {
      url: publicMediaUrl(images[0].path), message: job.text, access_token: token,
    });
    const id = r.post_id ?? r.id;
    return { done: true, remoteId: id, remoteUrl: `https://www.facebook.com/${id}` };
  }
  const params: Record<string, string> = { message: job.text, access_token: token };
  if (images.length > 1) {
    // Meerdere foto's: eerst onzichtbaar uploaden, dan samen in één bericht
    for (let i = 0; i < images.length; i++) {
      const r = await postForm(`${GRAPH}/${page}/photos`, {
        url: publicMediaUrl(images[i].path), published: "false", access_token: token,
      });
      params[`attached_media[${i}]`] = JSON.stringify({ media_fbid: r.id });
    }
  }
  const r = await postForm(`${GRAPH}/${page}/feed`, params);
  return { done: true, remoteId: r.id, remoteUrl: `https://www.facebook.com/${r.id}` };
};

// ------------------------------------------------------------------ Instagram
const instagram: Adapter = async (sb, job) => {
  const acc = await getAccount(sb, "instagram");
  const ig = acc.account_id, token = acc.access_token;
  let container: string | undefined = job.target.state?.container;

  if (!container) {
    const media = job.post.media.slice(0, 10);
    if (!media.length) throw new Error("Instagram heeft minstens één foto of video nodig");
    if (media.length === 1) {
      const m = media[0];
      const p: Record<string, string> = { caption: job.text, access_token: token };
      if (m.type === "video") { p.media_type = "REELS"; p.video_url = publicMediaUrl(m.path); }
      else p.image_url = publicMediaUrl(m.path);
      container = (await postForm(`${GRAPH}/${ig}/media`, p)).id;
    } else {
      const children: string[] = [];
      for (const m of media) {
        const p: Record<string, string> = { is_carousel_item: "true", access_token: token };
        if (m.type === "video") { p.media_type = "VIDEO"; p.video_url = publicMediaUrl(m.path); }
        else p.image_url = publicMediaUrl(m.path);
        children.push((await postForm(`${GRAPH}/${ig}/media`, p)).id);
      }
      container = (await postForm(`${GRAPH}/${ig}/media`, {
        media_type: "CAROUSEL", children: children.join(","), caption: job.text, access_token: token,
      })).id;
    }
  }

  const st = await getJson(`${GRAPH}/${container}?fields=status_code,status&access_token=${encodeURIComponent(token)}`);
  if (st.status_code === "ERROR" || st.status_code === "EXPIRED") {
    throw new Error(`Instagram kon de media niet verwerken: ${st.status ?? st.status_code}`);
  }
  if (st.status_code !== "FINISHED") return { done: false, state: { container } };

  const pub = await postForm(`${GRAPH}/${ig}/media_publish`, { creation_id: container!, access_token: token });
  let url: string | undefined;
  try { url = (await getJson(`${GRAPH}/${pub.id}?fields=permalink&access_token=${encodeURIComponent(token)}`)).permalink; } catch { /* niet nodig */ }
  return { done: true, remoteId: pub.id, remoteUrl: url };
};

// ------------------------------------------------------------------ TikTok
const TT = "https://open.tiktokapis.com/v2";

export async function tiktokToken(sb: SupabaseClient): Promise<Account> {
  const acc = await getAccount(sb, "tiktok");
  if (acc.expires_at && new Date(acc.expires_at).getTime() > Date.now() + 5 * 60_000) return acc;
  if (!acc.refresh_token) throw new Error("TikTok-token verlopen; koppel TikTok opnieuw");
  const r = await postForm(`${TT}/oauth/token/`, {
    client_key: env("TIKTOK_CLIENT_KEY"), client_secret: env("TIKTOK_CLIENT_SECRET"),
    grant_type: "refresh_token", refresh_token: acc.refresh_token,
  });
  const next = {
    ...acc, access_token: r.access_token, refresh_token: r.refresh_token ?? acc.refresh_token,
    expires_at: new Date(Date.now() + (r.expires_in ?? 86400) * 1000).toISOString(),
  };
  await saveAccount(sb, next);
  return next;
}

async function ttPost(path: string, token: string, body: unknown) {
  return readJson(await fetch(`${TT}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=UTF-8" },
    body: JSON.stringify(body),
  }));
}

/** Actuele gegevens van het TikTok-account (verplicht te tonen volgens TikTok's richtlijnen). */
export async function tiktokCreatorInfo(sb: SupabaseClient) {
  const acc = await tiktokToken(sb);
  const res = await fetch(`${TT}/post/publish/creator_info/query/`, {
    method: "POST",
    headers: { Authorization: `Bearer ${acc.access_token}`, "Content-Type": "application/json; charset=UTF-8" },
    body: "{}",
  });
  const j = await res.json().catch(() => ({}));
  const code = j?.error?.code;
  if (code && code !== "ok") {
    // bv. spam_risk_too_many_posts / reached_active_user_cap: nu niet posten
    throw new Error(code.startsWith("spam_risk") || code === "reached_active_user_cap"
      ? "Dit TikTok-account kan op dit moment niet posten. Probeer het later opnieuw."
      : `TikTok: ${j.error.message || code}`);
  }
  if (!res.ok) throw new Error(`TikTok: ${res.status}`);
  const d = j.data ?? {};
  return {
    nickname: d.creator_nickname ?? "", username: d.creator_username ?? "", avatar: d.creator_avatar_url ?? "",
    privacy_level_options: (d.privacy_level_options ?? []) as string[],
    comment_disabled: !!d.comment_disabled, duet_disabled: !!d.duet_disabled, stitch_disabled: !!d.stitch_disabled,
    max_video_post_duration_sec: d.max_video_post_duration_sec ?? null,
  };
}

const tiktok: Adapter = async (sb, job) => {
  const acc = await tiktokToken(sb);
  const token = acc.access_token;
  let publishId: string | undefined = job.target.state?.publish_id;

  if (!publishId) {
    const video = job.post.media.find((m) => m.type === "video");
    if (!video) throw new Error("TikTok heeft een video nodig");

    // Alles wat de gebruiker in de editor koos; niets standaard aan (TikTok-richtlijnen)
    const o = job.target.options ?? {};
    const info = await tiktokCreatorInfo(sb);
    const privacy = String(o.privacy ?? "");
    if (!privacy) throw new Error("Kies in de editor wie de TikTok-video mag zien");
    if (!info.privacy_level_options.includes(privacy)) throw new Error(`Privacy-keuze ${privacy} is niet (meer) beschikbaar voor dit TikTok-account`);
    const brandContent = !!(o.disclose && o.branded);
    const brandOrganic = !!(o.disclose && o.own);
    if (o.disclose && !brandContent && !brandOrganic) throw new Error("TikTok: geef aan of de inhoud jezelf, een ander merk of beide promoot");
    if (brandContent && privacy === "SELF_ONLY") throw new Error("TikTok: branded content kan niet op 'Alleen ik' staan");

    const { bytes, mime } = await downloadMedia(video.path);
    const size = bytes.byteLength;
    const MB = 1024 * 1024;
    const chunk = size <= 64 * MB ? size : 10 * MB;
    const count = Math.max(1, Math.floor(size / chunk));

    const init = await ttPost("/post/publish/video/init/", token, {
      post_info: {
        title: job.text.slice(0, 2200), privacy_level: privacy,
        disable_comment: info.comment_disabled || !o.comment,
        disable_duet: info.duet_disabled || !o.duet,
        disable_stitch: info.stitch_disabled || !o.stitch,
        brand_content_toggle: brandContent, brand_organic_toggle: brandOrganic,
      },
      source_info: { source: "FILE_UPLOAD", video_size: size, chunk_size: chunk, total_chunk_count: count },
    });
    publishId = init.data.publish_id;
    const uploadUrl: string = init.data.upload_url;

    for (let i = 0; i < count; i++) {
      const start = i * chunk;
      const end = i === count - 1 ? size : start + chunk; // laatste stuk krijgt de rest
      const res = await fetch(uploadUrl, {
        method: "PUT",
        headers: {
          "Content-Type": mime.startsWith("video/") ? mime : "video/mp4",
          "Content-Range": `bytes ${start}-${end - 1}/${size}`,
        },
        body: bytes.subarray(start, end),
      });
      if (!(res.status === 201 || res.status === 206 || res.ok)) {
        throw new Error(`TikTok-upload mislukt bij deel ${i + 1}/${count}: ${res.status} ${await res.text()}`);
      }
    }
  }

  const st = (await ttPost("/post/publish/status/fetch/", token, { publish_id: publishId })).data ?? {};
  if (st.status === "FAILED") throw new Error(`TikTok: ${st.fail_reason ?? "publiceren mislukt"}`);
  if (st.status === "PUBLISH_COMPLETE") {
    const postId = st.publicaly_available_post_id?.[0] ?? st.publicly_available_post_id?.[0];
    return { done: true, remoteId: String(postId ?? publishId) };
  }
  return { done: false, state: { publish_id: publishId } };
};

// ------------------------------------------------------------------ YouTube
async function youtubeToken(sb: SupabaseClient): Promise<string> {
  const acc = await getAccount(sb, "youtube");
  if (acc.expires_at && new Date(acc.expires_at).getTime() > Date.now() + 5 * 60_000) return acc.access_token;
  if (!acc.refresh_token) throw new Error("YouTube-token verlopen; koppel YouTube opnieuw");
  const r = await postForm("https://oauth2.googleapis.com/token", {
    client_id: env("GOOGLE_CLIENT_ID"), client_secret: env("GOOGLE_CLIENT_SECRET"),
    grant_type: "refresh_token", refresh_token: acc.refresh_token,
  });
  await saveAccount(sb, {
    ...acc, access_token: r.access_token,
    expires_at: new Date(Date.now() + (r.expires_in ?? 3600) * 1000).toISOString(),
  });
  return r.access_token;
}

const youtube: Adapter = async (sb, job) => {
  const video = job.post.media.find((m) => m.type === "video");
  if (!video) throw new Error("YouTube heeft een video nodig");
  const title = (job.target.yt_title || job.post.title || "Culturu").slice(0, 100);
  const token = await youtubeToken(sb);
  const { bytes, mime } = await downloadMedia(video.path);

  const init = await fetch(
    "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Length": String(bytes.byteLength),
        "X-Upload-Content-Type": mime,
      },
      body: JSON.stringify({
        snippet: { title, description: job.text.slice(0, 5000), categoryId: env("YOUTUBE_CATEGORY_ID", "22") },
        status: { privacyStatus: env("YOUTUBE_PRIVACY", "private"), selfDeclaredMadeForKids: false },
      }),
    },
  );
  if (!init.ok) await readJson(init);
  const location = init.headers.get("location");
  if (!location) throw new Error("YouTube gaf geen upload-adres terug");

  const up = await readJson(await fetch(location, {
    method: "PUT", headers: { "Content-Type": mime }, body: bytes,
  }));
  return { done: true, remoteId: up.id, remoteUrl: `https://www.youtube.com/watch?v=${up.id}` };
};

// ------------------------------------------------------------------ Website (WordPress, culturu.com)
// Inloggen met een WordPress-applicatiewachtwoord (secrets WP_USER en WP_APP_PASSWORD).
export function wpConfig() {
  const base = env("WP_URL", "https://www.culturu.com").replace(/\/+$/, "");
  const raw = `${env("WP_USER")}:${env("WP_APP_PASSWORD").replace(/\s+/g, "")}`;
  const auth = "Basic " + btoa(String.fromCharCode(...new TextEncoder().encode(raw)));
  return { base, api: `${base}/wp-json/wp/v2`, auth };
}

/** Controleert de inlog; geeft de naam van de WordPress-gebruiker terug. */
export async function wpCheck() {
  const { api, auth, base } = wpConfig();
  const me = await getJson(`${api}/users/me?context=edit&_fields=id,name,capabilities`, { Authorization: auth });
  if (me.capabilities && !me.capabilities.publish_posts) throw new Error(`WordPress-gebruiker ${me.name} mag geen berichten publiceren`);
  return { id: String(me.id), name: `${me.name} op ${new URL(base).host}` };
}

export async function wpCategories() {
  const { api, auth } = wpConfig();
  const list = await getJson(`${api}/categories?per_page=100&orderby=name&_fields=id,name,parent`, { Authorization: auth });
  return (list as any[]).map((c) => ({ id: c.id, name: String(c.name).replace(/&amp;/g, "&") }));
}

const escHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
const textToHtml = (t: string) =>
  t.trim().split(/\n\s*\n/).map((p) => `<p>${escHtml(p.trim()).replace(/\n/g, "<br>")}</p>`).join("\n");

const website: Adapter = async (_sb, job) => {
  const { api, auth } = wpConfig();
  const o = job.target.options ?? {};
  const title = String(o.title ?? "").trim() || job.post.title;
  if (!title) throw new Error("Website: vul een artikeltitel in");

  const uploaded: { id: number; url: string; type: string }[] = [];
  for (const m of job.post.media) {
    const { bytes, mime } = await downloadMedia(m.path);
    const name = (m.name || m.path.split("/").pop() || "bestand").replace(/[^\w.\-]+/g, "_");
    const r = await readJson(await fetch(`${api}/media`, {
      method: "POST",
      headers: { Authorization: auth, "Content-Type": mime, "Content-Disposition": `attachment; filename="${name}"` },
      body: bytes,
    }));
    uploaded.push({ id: r.id, url: r.source_url, type: m.type });
  }
  const featured = uploaded.find((u) => u.type === "image");
  const extra = uploaded.filter((u) => u !== featured).map((u) => u.type === "video"
    ? `<figure class="wp-block-video"><video controls src="${escHtml(u.url)}"></video></figure>`
    : `<figure class="wp-block-image"><img src="${escHtml(u.url)}" alt=""/></figure>`);

  const body: Record<string, unknown> = {
    title, content: [textToHtml(job.text), ...extra].join("\n"),
    status: o.status === "draft" ? "draft" : "publish",
  };
  if (featured) body.featured_media = featured.id;
  if (o.category) body.categories = [Number(o.category)];
  if (String(o.excerpt ?? "").trim()) body.excerpt = String(o.excerpt).trim();
  const r = await readJson(await fetch(`${api}/posts`, {
    method: "POST", headers: { Authorization: auth, "Content-Type": "application/json" }, body: JSON.stringify(body),
  }));
  return { done: true, remoteId: String(r.id), remoteUrl: r.link };
};

export const adapters: Record<Channel, Adapter> = { facebook, instagram, tiktok, youtube, website };
