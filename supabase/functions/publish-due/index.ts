// Wordt elke minuut aangeroepen door pg_cron (zie migrations/20261211000100_cron_planner.sql).
// Pakt posts die aan de beurt zijn en publiceert ze via de adapter van het kanaal.

import { admin } from "../_shared/common.ts";
import { adapters, Job, MediaItem } from "../_shared/adapters.ts";

const MAX_PER_RUN = Number(Deno.env.get("MAX_PER_RUN") ?? "3");
const MAX_ATTEMPTS = 60; // verwerken (Instagram/TikTok) mag ca. een uur duren

Deno.serve(async (req) => {
  const sb = admin();
  const secret = req.headers.get("x-cron-secret") ?? "";
  const { data: ok } = secret ? await sb.rpc("verify_cron_secret", { secret }) : { data: false };
  if (ok !== true) return new Response("Niet toegestaan", { status: 401 });
  const { data: targets, error } = await sb.rpc("claim_due_targets", { max_items: MAX_PER_RUN });
  if (error) return Response.json({ error: error.message }, { status: 500 });

  const results = [];
  for (const t of targets ?? []) {
    const log = async (ok: boolean, message: string) => {
      await sb.from("publish_log").insert({ post_id: t.post_id, target_id: t.id, channel: t.channel, ok, message });
    };
    try {
      const { data: post, error: pe } = await sb.from("posts").select("id,title,body,media").eq("id", t.post_id).single();
      if (pe || !post) throw new Error("Post niet gevonden");
      const job: Job = {
        post: { ...post, media: (post.media ?? []) as MediaItem[] },
        target: t,
        text: (t.body_override || "").trim() || post.body || "",
      };
      const out = await adapters[t.channel as keyof typeof adapters](sb, job);

      if (out.done) {
        await sb.from("post_targets").update({
          status: "gepubliceerd", remote_id: out.remoteId, remote_url: out.remoteUrl ?? null,
          published_at: new Date().toISOString(), error: null, state: {},
        }).eq("id", t.id);
        await log(true, out.remoteUrl ? `Gepubliceerd: ${out.remoteUrl}` : `Gepubliceerd (id ${out.remoteId})`);
        results.push({ id: t.id, channel: t.channel, status: "gepubliceerd" });
      } else if (t.attempts >= MAX_ATTEMPTS) {
        throw new Error("Platform bleef te lang bezig met verwerken");
      } else {
        await sb.from("post_targets").update({ status: "verwerken", state: out.state }).eq("id", t.id);
        if (!t.state?.container && !t.state?.publish_id) await log(true, "Geüpload, platform verwerkt de media");
        results.push({ id: t.id, channel: t.channel, status: "verwerken" });
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await sb.from("post_targets").update({ status: "mislukt", error: msg }).eq("id", t.id);
      await log(false, msg);
      results.push({ id: t.id, channel: t.channel, status: "mislukt", error: msg });
    }
  }
  return Response.json({ verwerkt: results.length, results });
});
