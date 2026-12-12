import { createClient, SupabaseClient } from "npm:@supabase/supabase-js@2";

export const env = (k: string, fallback?: string): string => {
  // trim(): geplakte secrets bevatten soms een spatie of lege regel
  const v = Deno.env.get(k)?.trim() || fallback;
  if (v === undefined) throw new Error(`Omgevingsvariabele ${k} ontbreekt`);
  return v;
};

export const SUPABASE_URL = env("SUPABASE_URL");
export const GRAPH_VERSION = env("META_GRAPH_VERSION", "v26.0");
export const GRAPH = `https://graph.facebook.com/${GRAPH_VERSION}`;
export const GRAPH_VIDEO = `https://graph-video.facebook.com/${GRAPH_VERSION}`;

export function admin(): SupabaseClient {
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? env("SERVICE_ROLE_KEY");
  return createClient(SUPABASE_URL, key, { auth: { persistSession: false } });
}

export const publicMediaUrl = (path: string) =>
  `${SUPABASE_URL}/storage/v1/object/public/media/${path.split("/").map(encodeURIComponent).join("/")}`;

export type Channel = "facebook" | "instagram" | "tiktok" | "youtube" | "website";

export interface Account {
  channel: Channel;
  account_id: string;
  account_name: string;
  access_token: string;
  refresh_token: string | null;
  expires_at: string | null;
  extra: Record<string, unknown>;
}

export async function getAccount(sb: SupabaseClient, channel: Channel): Promise<Account> {
  const { data, error } = await sb.from("channel_accounts").select("*").eq("channel", channel).maybeSingle();
  if (error) throw new Error(`Koppeling ${channel} lezen mislukt: ${error.message}`);
  if (!data) throw new Error(`${channel} is nog niet gekoppeld. Koppel het kanaal in het dashboard onder Kanalen.`);
  return data as Account;
}

export async function saveAccount(sb: SupabaseClient, a: Partial<Account> & { channel: Channel }) {
  const { error } = await sb.from("channel_accounts").upsert({ ...a, updated_at: new Date().toISOString() });
  if (error) throw new Error(`Koppeling ${a.channel} opslaan mislukt: ${error.message}`);
}

/** POST met form-encoded body; gooit een leesbare fout bij een API-fout. */
export async function postForm(url: string, params: Record<string, string>) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  });
  return readJson(res);
}

export async function getJson(url: string, headers: Record<string, string> = {}) {
  return readJson(await fetch(url, { headers }));
}

export async function readJson(res: Response) {
  const text = await res.text();
  let data: any;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok || data?.error?.message && data?.error?.code !== "ok") {
    const msg = data?.error?.message || data?.error_description || data?.message || data?.error || text || res.statusText;
    throw new Error(`${res.status} ${typeof msg === "string" ? msg : JSON.stringify(msg)}`.slice(0, 500));
  }
  return data;
}

export async function downloadMedia(path: string): Promise<{ bytes: Uint8Array<ArrayBuffer>; mime: string }> {
  const res = await fetch(publicMediaUrl(path));
  if (!res.ok) throw new Error(`Media ophalen mislukt (${res.status}) voor ${path}`);
  return { bytes: new Uint8Array(await res.arrayBuffer()), mime: res.headers.get("content-type") ?? "video/mp4" };
}

export const randomState = () => {
  const b = new Uint8Array(24);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
};
