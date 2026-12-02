// DialedUp push sender (Cloudflare Worker).
// Phones register here; when someone sends an IM or mail, their app asks this Worker to alert the
// recipient. Every request is checked against the DialedUp database with the sender's own sign-in,
// so nobody can send fake or spam alerts.
import { buildPushPayload } from "@block65/webcrypto-web-push";

const DB = "https://buddychat-48c0b-default-rtdb.firebaseio.com";
const API_KEY = "AIzaSyCXoMzDT9DxB6fEer3F-UuOQlChRhkUFYY";   // public Firebase web key (same as the website)
const LOGIN_RE = /^[a-z0-9]{3,16}$/;
const ORIGINS = ["https://dialedup.lol", "https://www.dialedup.lol", "https://dialed-up.github.io"];
// File types that may be shown directly in the browser. Everything else downloads as a plain file.
const INLINE_TYPES = /^(image\/(jpeg|png|gif|webp|heic|heif)|video\/(mp4|webm|quicktime)|audio\/[a-z0-9.+-]+)$/;
const DAILY_FILES = 60, DAILY_BYTES = 300 * 1024 * 1024;   // per person, to stop storage abuse

// The website's anti-bot pass (App Check) for a request, forwarded on that request's calls to Firebase
const fbHeaders = (ac, extra = {}) => (ac ? { ...extra, "X-Firebase-AppCheck": ac } : extra);

const cors = (req) => {
  const o = req.headers.get("origin") || "";
  return {
    "access-control-allow-origin": ORIGINS.includes(o) ? o : ORIGINS[0],
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "content-type, x-du-token, x-du-name, x-du-conv, x-du-appcheck, range",
    "access-control-expose-headers": "content-length, content-range, accept-ranges",
    "access-control-max-age": "86400",
  };
};
const json = (req, data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...cors(req) } });

/** Reads the uid out of a Firebase sign-in token (the database itself checks the token is real). */
function uidOf(token) {
  try {
    const p = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    return typeof p.user_id === "string" && /^[A-Za-z0-9]{10,40}$/.test(p.user_id) ? p.user_id : null;
  } catch { return null; }
}
async function dbGet(path, token, query = "", ac = "") {
  try {
    const r = await fetch(`${DB}/${path}.json?${query}${query ? "&" : ""}auth=${encodeURIComponent(token)}`, { headers: fbHeaders(ac) });
    if (!r.ok) return { ok: false, status: r.status };
    return { ok: true, val: await r.json() };
  } catch { return { ok: false, status: 502 }; }
}
const hash = async (s) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
const clip = (s, n) => String(s || "").replace(/\s+/g, " ").trim().slice(0, n);

async function sendTo(env, uid, note, skipDevice = null) {
  const list = await env.SUBS.list({ prefix: `sub:${uid}:` });
  const results = [];
  const vapid = { subject: "https://dialedup.lol", publicKey: env.VAPID_PUBLIC, privateKey: env.VAPID_PRIVATE };
  let sent = 0;
  await Promise.all(list.keys.map(async ({ name }) => {
    if (skipDevice && name.endsWith(":" + skipDevice)) { results.push("skipped: open on that device"); return; }
    const sub = await env.SUBS.get(name, "json");
    if (!sub) return;
    try {
      const payload = await buildPushPayload({ data: JSON.stringify(note), options: { ttl: 3600, urgency: "high", topic: note.tag?.slice(0, 32) } }, sub, vapid);
      const r = await fetch(sub.endpoint, payload);
      results.push(`${new URL(sub.endpoint).host}:${r.status}`);
      if (r.status === 404 || r.status === 410) await env.SUBS.delete(name);
      else if (r.ok) sent++;
    } catch (e) { results.push("error:" + String(e?.message || e).slice(0, 60)); }
  }));
  return { sent, phones: list.keys.length, results };
}

// ----- Private member emails: stored encrypted so a screen name can still be used to sign on and reset a password -----
async function mailKey(env) {
  const raw = Uint8Array.from(atob(env.MAIL_KEY), (c) => c.charCodeAt(0));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
const b64 = (u8) => btoa(String.fromCharCode(...u8));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function seal(env, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await mailKey(env), new TextEncoder().encode(text)));
  return b64(iv) + "." + b64(ct);
}
async function unseal(env, blob) {
  try {
    const [iv, ct] = String(blob).split(".");
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv) }, await mailKey(env), unb64(ct)));
  } catch { return null; }
}
async function emailForLogin(env, login, ac = "") {
  if (!LOGIN_RE.test(login)) return null;
  try {
    const r = await fetch(`${DB}/loginmail/${login}.json`, { headers: fbHeaders(ac) });
    const v = r.ok ? await r.json() : null;
    return typeof v === "string" ? await unseal(env, v) : null;
  } catch { return null; }
}
const identity = (method, body, ac = "") => fetch(`https://identitytoolkit.googleapis.com/v1/accounts:${method}?key=${API_KEY}`, {
  method: "POST", headers: fbHeaders(ac, { "content-type": "application/json" }), body: JSON.stringify(body) });
/** Per-key limit (e.g. per screen name or per network address). */
async function tooMany(env, key, max, seconds) {
  const k = `lim:${key}:${Math.floor(Date.now() / (seconds * 1000))}`;
  const n = Number((await env.SUBS.get(k)) || 0);
  if (n >= max) return true;
  await env.SUBS.put(k, String(n + 1), { expirationTtl: Math.max(60, seconds * 2) });
  return false;
}

/** Simple per-sender limit: 30 alerts a minute. */
async function overLimit(env, uid) {
  const key = `rate:${uid}:${Math.floor(Date.now() / 60000)}`;
  const n = Number((await env.SUBS.get(key)) || 0);
  if (n >= 30) return true;
  await env.SUBS.put(key, String(n + 1), { expirationTtl: 120 });
  return false;
}


// ----- DialedUp Browser "reader view": fetch a real web page and hand back just its readable parts -----
// No scripts, styles, logins or cookies come through: only text, headings, pictures, links and simple search boxes.
// The website cleans it again before showing it.
const READ_TAGS = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "a", "img", "ul", "ol", "li", "blockquote", "pre", "code", "em", "strong", "b", "i", "u",
  "br", "hr", "figure", "figcaption", "table", "thead", "tbody", "tr", "td", "th", "div", "span", "small", "sup", "sub", "dl", "dt", "dd", "time", "picture",
  "form", "input", "button", "label", "article", "main", "section"]);
const READ_DROP = "script, style, noscript, template, svg, canvas, iframe, object, embed, video, audio, nav, footer, aside, head, select, textarea, dialog, " +
  "[aria-hidden=true], [hidden], [role=navigation], [role=banner], [role=contentinfo], [role=dialog], [class*=cookie], [id*=cookie], [class*=newsletter], [class*=advert], [id*=advert], [class*=paywall]";
const VOID = new Set(["img", "br", "hr", "input"]);
const verified = new Map();   // sign-in tokens checked recently (per server copy)
const readHits = new Map();   // pages per person per minute (per server copy)

function okHost(u) {
  if (!/^https?:$/.test(u.protocol) || u.username || u.password || (u.port && !["80", "443"].includes(u.port))) return false;
  const h = u.hostname.toLowerCase();
  if (!h.includes(".") || /^[\d.]+$/.test(h) || h.includes(":") || h.startsWith("[")) return false;   // no bare names or IP addresses
  return !/(^|\.)(localhost|local|internal|lan|home|corp|intranet|arpa)$/.test(h);
}
const absURL = (v, base) => { try { const u = new URL(v, base); return /^https?:$/.test(u.protocol) ? u.toString() : ""; } catch { return ""; } };
const attrEsc = (v) => String(v).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

async function readPage(target) {
  let url = new URL(target), res = null;
  for (let hop = 0; hop < 6; hop++) {
    if (!okHost(url)) return { error: "That address can't be opened." };
    res = await fetch(url.toString(), { redirect: "manual", cf: { cacheTtl: 300, cacheEverything: true },
      headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36",
        "accept": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5", "accept-language": "en-US,en;q=0.9" } });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) { url = new URL(res.headers.get("location"), url); continue; }
    break;
  }
  if (!res || res.status >= 300) return { error: `The site answered ${res ? res.status : "nothing"}.`, status: res?.status };
  const type = res.headers.get("content-type") || "";
  if (!/text\/html|application\/xhtml/.test(type)) return { error: "That isn't a web page.", type: type.split(";")[0] };
  const base = url.toString();
  let title = "", image = "", desc = "", site = "";
  const all = [], main = [];
  let inMain = 0, mainText = 0, allText = 0, size = 0;
  const LIMIT = 600000;
  const emit = (h, text = 0) => {
    if (size > LIMIT) return;
    size += h.length; all.push(h); allText += text;
    if (inMain > 0) { main.push(h); mainText += text; }
  };
  let inTitle = false;
  const cleaned = new HTMLRewriter()
    .on("title", { element(e) { inTitle = true; e.onEndTag(() => { inTitle = false; }); }, text(t) { if (inTitle && title.length < 200) title += t.text; } })
    .on('meta[property="og:image"], meta[name="twitter:image"]', { element(e) { if (!image) image = absURL(e.getAttribute("content") || "", base); } })
    .on('meta[property="og:description"], meta[name=description]', { element(e) { if (!desc) desc = (e.getAttribute("content") || "").slice(0, 300); } })
    .on('meta[property="og:site_name"]', { element(e) { if (!site) site = (e.getAttribute("content") || "").slice(0, 60); } })
    .on('meta[property="og:title"]', { element(e) { if (!title) title = (e.getAttribute("content") || "").slice(0, 200); } })
    .on(READ_DROP, { element(e) { e.remove(); } })
    .transform(res);
  await new HTMLRewriter()
    .on("*", {
      element(e) {
        const tag = e.tagName.toLowerCase();
        const isMain = tag === "article" || tag === "main" || e.getAttribute("role") === "main";
        const keep = READ_TAGS.has(tag), closes = !VOID.has(tag) && e.canHaveContent !== false && !e.selfClosing;
        if (isMain && closes) inMain++;
        if (closes && (isMain || keep)) {
          try { e.onEndTag(() => { if (keep) emit(`</${tag}>`); if (isMain) inMain--; }); } catch { if (isMain) inMain--; }
        }
        if (!keep) return;
        let attrs = "";
        if (tag === "a") { const h = absURL(e.getAttribute("href") || "", base); if (h) attrs = ` href="${attrEsc(h)}"`; }
        else if (tag === "img") {
          const srcset = (e.getAttribute("srcset") || e.getAttribute("data-srcset") || "").split(",").map((x) => x.trim().split(/\s+/)[0]).filter(Boolean);
          const src = absURL(e.getAttribute("data-src") || e.getAttribute("src") || srcset[srcset.length - 1] || "", base);
          if (!src || src.startsWith("data:")) return;
          attrs = ` src="${attrEsc(src)}" alt="${attrEsc((e.getAttribute("alt") || "").slice(0, 200))}"`;
        } else if (tag === "form") {
          attrs = ` action="${attrEsc(absURL(e.getAttribute("action") || "", base) || base)}" method="${(e.getAttribute("method") || "get").toLowerCase() === "post" ? "post" : "get"}"`;
        } else if (tag === "input" || tag === "button") {
          const type = (e.getAttribute("type") || (tag === "button" ? "submit" : "text")).toLowerCase();
          if (!["text", "search", "hidden", "submit"].includes(type)) return;
          for (const a of ["name", "value", "placeholder"]) { const v = e.getAttribute(a); if (v != null) attrs += ` ${a}="${attrEsc(v.slice(0, 300))}"`; }
          attrs += ` type="${type}"`;
        }
        emit(`<${tag}${attrs}>`);
      },
    })
    .onDocument({ text(t) { if (!inTitle && t.text) emit(t.text.replace(/</g, "&lt;").replace(/>/g, "&gt;"), t.text.trim().length); } })
    .transform(cleaned).arrayBuffer();
  const pick = mainText > 400 ? main : all;
  return { url: base, title: title.trim().replace(/\s+/g, " "), image, desc, site, html: pick.join(""), size };
}

export default {
  async fetch(req, env, ctx) {
    if (req.method === "OPTIONS") return new Response(null, { headers: cors(req) });
    const ac = (req.headers.get("x-du-appcheck") || "").slice(0, 2000);
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/") return json(req, { ok: true, service: "DialedUp push" });

    // ----- Files people send in IMs (up to 25 MB, kept 24 hours) -----
    if (req.method === "GET" && url.pathname.startsWith("/f/")) {
      const id = url.pathname.slice(3);
      if (!/^[a-f0-9]{32}$/.test(id)) return new Response("not found", { status: 404, headers: cors(req) });
      const { value, metadata } = await env.SUBS.getWithMetadata(`file:${id}`, "arrayBuffer");
      if (!value) return new Response("This file has expired.", { status: 404, headers: cors(req) });
      const raw = String(metadata?.type || "").toLowerCase();
      const inline = INLINE_TYPES.test(raw);
      const base = { ...cors(req), "content-type": inline ? raw : "application/octet-stream", "accept-ranges": "bytes", "cache-control": "private, max-age=86400",
        "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(metadata?.name || "file")}`,
        "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox", "referrer-policy": "no-referrer" };
      const range = req.headers.get("range")?.match(/bytes=(\d*)-(\d*)/);
      if (range) {   // videos on iPhone need this
        const size = value.byteLength;
        const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
        const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
        if (start >= size || start > end) return new Response(null, { status: 416, headers: { ...base, "content-range": `bytes */${size}` } });
        return new Response(value.slice(start, end + 1), { status: 206, headers: { ...base, "content-range": `bytes ${start}-${end}/${size}`, "content-length": String(end - start + 1) } });
      }
      return new Response(value, { headers: { ...base, "content-length": String(value.byteLength) } });
    }
    if (req.method === "POST" && url.pathname === "/upload") {
      const token = req.headers.get("x-du-token") || "";
      const me = uidOf(token);
      const conv = req.headers.get("x-du-conv") || "";
      const okConv = conv === "story" || (/^[A-Za-z0-9]{10,40}_[A-Za-z0-9]{10,40}$/.test(conv) && conv.split("_").includes(me));
      if (!me || !okConv) return json(req, { error: "not allowed" }, 403);
      const len = Number(req.headers.get("content-length") || 0);
      if (len > 25 * 1024 * 1024) return json(req, { error: "too big" }, 413);
      const check = await dbGet(`users/${me}/screenName`, token, "", ac);
      if (!check.ok) return json(req, { error: "not signed in" }, 401);
      // daily allowance per person
      const qKey = `quota:${me}:${new Date().toISOString().slice(0, 10)}`;
      const q = (await env.SUBS.get(qKey, "json")) || { n: 0, b: 0 };
      if (q.n >= DAILY_FILES || q.b + len > DAILY_BYTES) return json(req, { error: "daily limit reached" }, 429);
      const buf = await req.arrayBuffer();
      if (buf.byteLength > 25 * 1024 * 1024) return json(req, { error: "too big" }, 413);
      await env.SUBS.put(qKey, JSON.stringify({ n: q.n + 1, b: q.b + buf.byteLength }), { expirationTtl: 60 * 60 * 26 });
      const id = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
      const name = decodeURIComponent(req.headers.get("x-du-name") || "file").slice(0, 100);
      await env.SUBS.put(`file:${id}`, buf, { expirationTtl: 60 * 60 * 24,
        metadata: { type: (req.headers.get("content-type") || "application/octet-stream").slice(0, 100), name, from: me, conv, size: buf.byteLength } });
      return json(req, { ok: true, url: `${url.origin}/f/${id}`, size: buf.byteLength });
    }
    if (req.method !== "POST") return json(req, { error: "not found" }, 404);
    let body;
    try { body = await req.json(); } catch { return json(req, { error: "bad request" }, 400); }

    // ----- Sign on with a screen name after the account moved to a real email -----
    if (url.pathname === "/signin-email") {
      const login = String(body.login || ""), password = String(body.password || "");
      const ip = req.headers.get("cf-connecting-ip") || "?";
      if (await tooMany(env, "si:" + login, 10, 600) || await tooMany(env, "sip:" + ip, 30, 600)) return json(req, { error: "slow down" }, 429);
      const email = await emailForLogin(env, login, ac);
      if (!email || !password) return json(req, { error: "no" }, 401);
      const r = await identity("signInWithPassword", { email, password, returnSecureToken: false }, ac);
      return r.ok ? json(req, { email }) : json(req, { error: "no" }, 401);
    }
    // ----- "Forgot password?": Firebase emails a reset link to the member's confirmed email -----
    if (url.pathname === "/reset") {
      const login = String(body.login || "");
      const ip = req.headers.get("cf-connecting-ip") || "?";
      if (await tooMany(env, "rs:" + login, 3, 3600) || await tooMany(env, "rsp:" + ip, 10, 3600)) return json(req, { ok: true });
      const email = await emailForLogin(env, login, ac);
      if (email) await identity("sendOobCode", { requestType: "PASSWORD_RESET", email }, ac).catch(() => {});
      return json(req, { ok: true });   // same answer either way, so nobody can tell which names have emails
    }

    const token = String(body.token || "");
    const me = uidOf(token);
    if (!me) return json(req, { error: "sign in first" }, 401);

    // ----- DialedUp Browser reader view (signed-in members only, so it can't be used as a free proxy) -----
    if (url.pathname === "/read") {
      const minute = Math.floor(Date.now() / 60000), hk = me + ":" + minute;
      readHits.set(hk, (readHits.get(hk) || 0) + 1);
      if (readHits.size > 5000) readHits.clear();
      if (readHits.get(hk) > 40) return json(req, { error: "Slow down a little." }, 429);
      if (!(verified.get(token) > Date.now())) {
        const check = await dbGet(`users/${me}/screenName`, token, "", ac);
        if (!check.ok) return json(req, { error: "not signed in" }, 401);
        if (verified.size > 2000) verified.clear();
        verified.set(token, Date.now() + 10 * 60000);
      }
      let target;
      try { target = new URL(String(body.u || "")); } catch { return json(req, { error: "That isn't a web address." }, 400); }
      try { return json(req, await readPage(target)); }
      catch (e) { return json(req, { error: "Couldn't load that page." }, 200); }
    }

    // ----- A phone signs up for alerts -----
    if (url.pathname === "/subscribe" || url.pathname === "/unsubscribe") {
      const sub = body.sub;
      if (!sub?.endpoint || !/^https:\/\//.test(sub.endpoint) || !sub.keys?.p256dh || !sub.keys?.auth) return json(req, { error: "bad subscription" }, 400);
      const check = await dbGet(`users/${me}/screenName`, token, "", ac);   // proves the token is real and theirs
      if (!check.ok) return json(req, { error: "not signed in" }, 401);
      const key = `sub:${me}:${await hash(sub.endpoint)}`;
      if (url.pathname === "/unsubscribe") { await env.SUBS.delete(key); return json(req, { ok: true }); }
      // One phone per site per person: drop older sign-ups from this same site (e.g. a deleted Home Screen app)
      const site = req.headers.get("origin") || "";
      const mine = await env.SUBS.list({ prefix: `sub:${me}:` });
      for (const k of mine.keys) if (k.name !== key && k.metadata?.site === site && k.metadata?.device === String(body.device || "")) await env.SUBS.delete(k.name);
      await env.SUBS.put(key, JSON.stringify({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } }),
        { expirationTtl: 60 * 60 * 24 * 90, metadata: { site, device: String(body.device || "").slice(0, 40), at: Date.now() } });
      return json(req, { ok: true });
    }

    // ----- Save your private email (encrypted) under your login name -----
    if (url.pathname === "/link-email") {
      const email = String(body.email || "").trim().toLowerCase();
      const login = String(body.login || "");
      if (!/^[^\s@]{1,64}@[^\s@]+\.[a-z]{2,}$/.test(email) || email.length > 100 || !LOGIN_RE.test(login)) return json(req, { error: "bad email" }, 400);
      if (await overLimit(env, me)) return json(req, { error: "slow down" }, 429);
      const owner = await dbGet(`screennames/${login}`, token, "", ac);
      if (!owner.ok || owner.val !== me) return json(req, { error: "not yours" }, 403);
      const r = await fetch(`${DB}/loginmail/${login}.json?auth=${encodeURIComponent(token)}`, { method: "PUT", headers: fbHeaders(ac), body: JSON.stringify(await seal(env, email)) });
      return r.ok ? json(req, { ok: true }) : json(req, { error: "couldn't save" }, 502);
    }

    // ----- "Send me a test alert" (arrives 10 seconds later so there's time to close the app) -----
    if (url.pathname === "/test") {
      const check = await dbGet(`users/${me}/screenName`, token, "", ac);
      if (!check.ok) return json(req, { error: "not signed in" }, 401);
      if (await overLimit(env, me)) return json(req, { error: "slow down" }, 429);
      const phones = (await env.SUBS.list({ prefix: `sub:${me}:` })).keys.length;
      ctx.waitUntil(new Promise((r) => setTimeout(r, 10000)).then(async () => {
        const out = await sendTo(env, me, { title: "🔔 DialedUp test alert", body: "It works! You'll get alerts like this for new IMs and mail.", tag: "test", url: "./" });
        await env.SUBS.put(`last:${me}`, JSON.stringify({ at: new Date().toISOString(), kind: "test", ...out }), { expirationTtl: 86400 * 3 });
      }));
      return json(req, { ok: true, phones });
    }

    // ----- Someone sent an IM or mail: alert the recipient -----
    if (url.pathname === "/notify") {
      const to = String(body.to || "");
      if (!/^[A-Za-z0-9]{10,40}$/.test(to) || to === me) return json(req, { error: "bad recipient" }, 400);
      if (await overLimit(env, me)) return json(req, { error: "slow down" }, 429);
      const fresh = (ts) => typeof ts === "number" && Math.abs(Date.now() - ts) < 120000;
      let note;
      if (body.kind === "im") {
        // Check the real conversation: the newest message must be from the sender and brand new.
        // (Writing there already passes the database's block check, so blocked people can't send alerts.)
        const conv = [me, to].sort().join("_");
        const last = await dbGet(`messages/${conv}`, token, 'orderBy=%22%24key%22&limitToLast=1', ac);
        const msg = last.ok && last.val ? Object.values(last.val)[0] : null;
        if (!msg || msg.from !== me || !fresh(msg.ts)) return json(req, { error: "no such message" }, 403);
        const name = (await dbGet(`names/${me}`, token, "", ac)).val || "A homie";
        const preview = msg.media ? { photo: "📷 Photo", video: "🎬 Video", audio: "🎵 Audio" }[msg.media.kind] || "📎 File" : msg.text;
        note = { title: `💬 ${clip(name, 24)}`, body: clip(preview, 120) || "New Instant Message", tag: `im-${me}`, url: "./" };
      } else if (body.kind === "mail") {
        const sentId = String(body.sentId || "");
        if (!/^[-_A-Za-z0-9]{10,40}$/.test(sentId)) return json(req, { error: "bad mail" }, 400);
        const item = await dbGet(`mailsent/${me}/${sentId}`, token, "", ac);
        if (!item.ok || !item.val || item.val.to !== to || !fresh(item.val.ts)) return json(req, { error: "no such mail" }, 403);
        const name = (await dbGet(`names/${me}`, token, "", ac)).val || "Someone";
        note = { title: "📬 You have mail!", body: `From ${clip(name, 24)}: ${clip(item.val.subject, 80) || "(no subject)"}`, tag: "mail", url: "./" };
      } else return json(req, { error: "bad kind" }, 400);

      // Don't buzz the one device that has DialedUp open on screen right now; every other device still gets it.
      const them = await dbGet(`users/${to}`, token, "", ac);
      const v = them.ok && them.val ? them.val : {};
      const openDevice = v.fg === true && typeof v.fgDev === "string" && /^[0-9a-f]{24}$/.test(v.fgDev) && Date.now() - (v.fgAt || 0) < 150000 ? v.fgDev : null;
      const log = (o) => env.SUBS.put(`last:${to}`, JSON.stringify({ at: new Date().toISOString(), kind: body.kind, from: me.slice(0, 5), ...o }), { expirationTtl: 86400 * 3 });

      const out = await sendTo(env, to, note, openDevice);
      await log(out);
      return json(req, { ok: true, ...out });
    }
    return json(req, { error: "not found" }, 404);
  },
};
