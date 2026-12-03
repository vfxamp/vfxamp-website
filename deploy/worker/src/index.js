// vfxamp.com Worker. DRAFT, not deployed.
//
// Public:   everything in dist/ (landing page, zone.css) served straight from static assets.
// Private:  /clients/*, /api/*. Cloudflare Access (one-time email code) sits in front of these
//           paths; this Worker ALSO verifies the Access JWT and checks the signed-in email is
//           allowed into that specific zone (ZONE_ACCESS secret). Belt and braces: a mistake in
//           the Access policy alone can't expose one client's zone to another client.
//
// Events API matches server/serve.py exactly (routes, validation, data shape).

import { EmailMessage } from "cloudflare:email";
import ZONES_RAW from "../../zones.json";

const ZONES = Object.fromEntries(Object.entries(ZONES_RAW).filter(([k]) => !k.startsWith("_")));
const KINDS = new Set(["approve", "note", "withdraw"]);
const MAX_BODY = 4000;
const PRIVATE = { "cache-control": "private, no-store", "x-robots-tag": "noindex, nofollow" };

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    // www -> apex is a Cloudflare Redirect Rule (static assets are served before the Worker runs).
    const path = url.pathname;
    if (!(path === "/clients" || path.startsWith("/clients/") || path.startsWith("/api/"))) {
      return env.ASSETS.fetch(req);
    }

    const email = await verifyAccess(req, env);
    if (!email) return text(403, "Please sign in again.");
    const allowed = zonesFor(email, env);

    // /clients or /clients/ -> the signed-in client's zone
    if (path === "/clients" || path === "/clients/") {
      if (allowed.length === 1) return Response.redirect(`${url.origin}/clients/${allowed[0]}/`, 302);
      if (allowed.length > 1) return zonePicker(allowed);
      return text(403, "This email doesn't have a client zone yet. Contact Ian Ward.");
    }

    let m = path.match(/^\/api\/zones\/([a-z0-9-]+)\/events\/?$/);
    if (m) {
      const zone = m[1];
      if (!ZONES[zone] || !allowed.includes(zone)) return json(404, { error: "Unknown zone." });
      if (req.method === "GET") return listEvents(env, zone);
      if (req.method === "POST") return addEvent(req, env, ctx, zone, email, url);
      return json(405, { error: "Method not allowed." });
    }

    m = path.match(/^\/clients\/([a-z0-9-]+)(\/.*)?$/);
    if (!m || !ZONES[m[1]] || !allowed.includes(m[1])) return text(404, "Not found.");
    const zone = m[1], rest = m[2] || "";
    if (!m[2]) return Response.redirect(`${url.origin}/clients/${zone}/`, 302);
    const media = rest.match(/^\/media\/([A-Za-z0-9._-]+)$/);
    if (media) return serveMedia(req, env, `${zone}/${media[1]}`);

    const res = await env.ASSETS.fetch(req);
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(PRIVATE)) out.headers.set(k, v);
    return out;
  },
};

// ---------- identity ----------

let certCache = { at: 0, keys: [] };

async function verifyAccess(req, env) {
  const token = req.headers.get("cf-access-jwt-assertion");
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(b64urlText(parts[0]));
    const payload = JSON.parse(b64urlText(parts[1]));
    const now = Math.floor(Date.now() / 1000);
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (header.alg !== "RS256") return null;
    if (!aud.includes(env.ACCESS_AUD)) return null;
    if (payload.iss !== `https://${env.ACCESS_TEAM_DOMAIN}`) return null;
    if (!payload.exp || payload.exp < now) return null;
    if (payload.nbf && payload.nbf > now + 60) return null;

    let jwk = await findKey(env, header.kid, false);
    if (!jwk) jwk = await findKey(env, header.kid, true); // key rotation
    if (!jwk) return null;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlBytes(parts[2]),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
    return ok && payload.email ? String(payload.email).toLowerCase() : null;
  } catch {
    return null;
  }
}

async function findKey(env, kid, refresh) {
  if (refresh || Date.now() - certCache.at > 3600_000) {
    const r = await fetch(`https://${env.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`);
    if (r.ok) certCache = { at: Date.now(), keys: (await r.json()).keys || [] };
  }
  return certCache.keys.find((k) => k.kid === kid);
}

function zonesFor(email, env) {
  let map = {};
  try { map = JSON.parse(env.ZONE_ACCESS || "{}"); } catch { return []; }
  return Object.keys(map).filter((z) => ZONES[z] && (map[z] || []).map((e) => e.toLowerCase()).includes(email));
}

// ---------- events ----------

async function listEvents(env, zone) {
  const { results } = await env.DB.prepare(
    "SELECT id, zone, shot, kind, ref, frame, body, author, created_at FROM events WHERE zone = ? ORDER BY created_at, rowid"
  ).bind(zone).all();
  return json(200, { zone, events: results });
}

async function addEvent(req, env, ctx, zone, email, url) {
  const origin = req.headers.get("origin");
  if (origin && origin !== url.origin) return json(403, { error: "Bad origin." });
  const raw = await req.text();
  if (raw.length > 16384) return json(413, { error: "Too large." });
  let data;
  try { data = JSON.parse(raw); } catch { return json(400, { error: "Bad JSON." }); }
  const err = await validate(env, zone, data);
  if (err) return json(400, { error: err });

  const event = {
    id: crypto.randomUUID(), zone, shot: data.shot, kind: data.kind,
    ref: data.ref ?? null, frame: data.frame ?? null,
    body: data.kind === "note" ? data.body.trim() : null,
    author: email, created_at: new Date().toISOString(),
  };
  await env.DB.prepare(
    "INSERT INTO events (id, zone, shot, kind, ref, frame, body, author, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).bind(event.id, zone, event.shot, event.kind, event.ref, event.frame, event.body, email, event.created_at).run();

  if (event.kind !== "withdraw") ctx.waitUntil(notify(env, event).catch(() => {}));
  return json(201, { event });
}

async function validate(env, zone, d) {
  if (!d || typeof d !== "object" || Array.isArray(d)) return "Body must be a JSON object.";
  if (!ZONES[zone].shots.includes(d.shot)) return "Unknown shot.";
  if (!KINDS.has(d.kind)) return "Unknown kind.";
  if (d.frame != null && (!Number.isInteger(d.frame) || d.frame < 1 || d.frame > 100000)) return "Bad frame.";
  if (d.kind === "note") {
    if (typeof d.body !== "string" || !d.body.trim()) return "A note needs text.";
    if (d.body.length > MAX_BODY) return "Note is too long.";
  } else if (d.body != null) return "Only notes carry text.";
  if (d.kind === "withdraw") {
    const t = await env.DB.prepare("SELECT shot, kind FROM events WHERE id = ? AND zone = ?").bind(String(d.ref), zone).first();
    if (!t || t.shot !== d.shot || t.kind === "withdraw") return "Nothing to undo.";
  } else if (d.ref != null) return "Only withdraw carries ref.";
  return null;
}

async function notify(env, e) {
  if (!env.NOTIFY || !env.NOTIFY_TO) return;
  // Deliberately no note text and no client email in the message: just enough to go and look.
  const what = e.kind === "approve" ? "approved" : "left a note on";
  const subject = `[VFXAmp] ${e.zone}: ${what} ${e.shot}`;
  const body = `Zone ${e.zone}: the client ${what} ${e.shot}${e.frame ? ` (frame ${e.frame})` : ""}.\r\n` +
    `Open https://vfxamp.com/clients/${e.zone}/ to read it.\r\n`;
  const raw = [
    `From: VFXAmp zones <${env.NOTIFY_FROM}>`, `To: ${env.NOTIFY_TO}`, `Subject: ${subject}`,
    `Message-ID: <${e.id}@vfxamp.com>`, `Date: ${new Date().toUTCString()}`,
    "MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8", "", body,
  ].join("\r\n");
  await env.NOTIFY.send(new EmailMessage(env.NOTIFY_FROM, env.NOTIFY_TO, raw));
}

// ---------- media (private R2, byte ranges for video seeking) ----------

async function serveMedia(req, env, key) {
  if (req.method !== "GET" && req.method !== "HEAD") return text(405, "Method not allowed.");
  const obj = await env.MEDIA.get(key, { range: req.headers, onlyIf: req.headers });
  if (!obj) return text(404, "Not found.");
  const h = new Headers(PRIVATE);
  obj.writeHttpMetadata(h);
  h.set("etag", obj.httpEtag);
  h.set("accept-ranges", "bytes");
  if (key.endsWith(".mov")) h.set("content-disposition", `attachment; filename="${key.split("/").pop()}"`);
  if (!("body" in obj)) return new Response(null, { status: 304, headers: h });

  let status = 200;
  if (req.headers.has("range") && obj.range) {
    const r = obj.range, size = obj.size;
    const start = "suffix" in r ? Math.max(0, size - r.suffix) : (r.offset ?? 0);
    const end = "suffix" in r ? size - 1 : Math.min(size - 1, start + (r.length ?? size - start) - 1);
    h.set("content-range", `bytes ${start}-${end}/${size}`);
    h.set("content-length", String(end - start + 1));
    status = 206;
  } else {
    h.set("content-length", String(obj.size));
  }
  return new Response(req.method === "HEAD" ? null : obj.body, { status, headers: h });
}

// ---------- helpers ----------

function zonePicker(zones) {
  const items = zones.map((z) => `<li><a href="/clients/${z}/">${z.toUpperCase()}</a></li>`).join("");
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>Your projects: VFXAmp</title><link rel="stylesheet" href="/clients/zone.css">` +
    `<div class="wrap"><div class="phead"><h1>Your projects</h1><ul>${items}</ul></div></div>`,
    { headers: { "content-type": "text/html; charset=utf-8", ...PRIVATE } });
}
const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", ...PRIVATE } });
const text = (status, s) => new Response(s, { status, headers: { "content-type": "text/plain; charset=utf-8", ...PRIVATE } });
const b64urlBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
const b64urlText = (s) => new TextDecoder().decode(b64urlBytes(s));
