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

// ----- Web search for the DialedUp Browser: Google first, then other engines if Google says no -----
const stripTags = (h) => String(h || "").replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
const decodeAttr = (v) => String(v || "").replace(/&amp;/g, "&").replace(/&#x3d;|&#61;/gi, "=");
function bingTarget(href) {
  try {
    const u = new URL(href);
    if (/bing\.com$/.test(u.hostname) && u.pathname.startsWith("/ck/a")) {
      const enc = (u.searchParams.get("u") || "").replace(/^a1/, "").replace(/-/g, "+").replace(/_/g, "/");
      return atob(enc + "===".slice((enc.length + 3) % 4));
    }
  } catch {}
  return href;
}
const ENGINES = [
  { name: "Google", url: (q) => `https://www.google.com/search?q=${encodeURIComponent(q)}&gbv=1&hl=en&num=12`, ua: "Lynx/2.9.0dev.12 libwww-FM/2.14 SSL-MM/1.4.1 GNUTLS/3.7.8",
    parse(h) {
      const out = [];
      for (const m of h.matchAll(/<a href="\/url\?q=([^"&]+)[^"]*"[^>]*>([\s\S]*?)<\/a>/g)) {
        const url = decodeURIComponent(m[1]);
        if (/^https?:\/\/(www\.|maps\.|accounts\.|support\.|policies\.)?google\./.test(url)) continue;
        const rest = h.slice(m.index + m[0].length, m.index + m[0].length + 900);
        out.push({ url, title: stripTags(m[2]), snippet: stripTags(rest).slice(0, 220) });
      }
      return out;
    } },
  { name: "DuckDuckGo", url: (q) => `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`,
    parse(h) {
      const out = [];
      for (const m of h.matchAll(/<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>([\s\S]{0,1500}?)(?=class="result__a"|$)/g)) {
        let url = decodeAttr(m[1]);
        try { const u = new URL(url, "https://duckduckgo.com"); url = u.searchParams.get("uddg") || u.toString(); } catch {}
        const sn = /class="result__snippet"[^>]*>([\s\S]*?)<\/a>/.exec(m[3]);
        if (!/duckduckgo\.com\/y\.js/.test(url)) out.push({ url, title: stripTags(m[2]), snippet: stripTags(sn?.[1]).slice(0, 220) });
      }
      return out;
    } },
  { name: "Bing", url: (q) => `https://www.bing.com/search?q=${encodeURIComponent(q)}&setlang=en`,
    parse(h) {
      const out = [];
      for (const m of h.matchAll(/<li class="b_algo"[\s\S]*?<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>([\s\S]*?)<\/li>/g)) {
        const sn = /<p[^>]*>([\s\S]*?)<\/p>/.exec(m[3]);
        out.push({ url: bingTarget(decodeAttr(m[1])), title: stripTags(m[2]), snippet: stripTags(sn?.[1]).slice(0, 220) });
      }
      return out;
    } },
  { name: "Mojeek", url: (q) => `https://www.mojeek.com/search?q=${encodeURIComponent(q)}`,
    parse(h) {
      const out = [];
      for (const m of h.matchAll(/<a[^>]*class="title"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>([\s\S]{0,1200}?)(?=class="title"|$)/g)) {
        const sn = /<p class="s">([\s\S]*?)<\/p>/.exec(m[3]);
        out.push({ url: decodeAttr(m[1]), title: stripTags(m[2]), snippet: stripTags(sn?.[1]).slice(0, 220) });
      }
      return out;
    } },
];
async function webSearch(q) {
  const tried = [];
  for (const e of ENGINES) {
    try {
      const r = await fetch(e.url(q), { cf: { cacheTtl: 600, cacheEverything: true }, headers: { "user-agent": e.ua || "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36",
        accept: "text/html", "accept-language": "en-US,en;q=0.9" } });
      const h = r.ok ? await r.text() : "";
      const results = (r.ok && !/\/sorry\//.test(r.url) ? e.parse(h) : []).filter((x) => /^https?:\/\//.test(x.url) && x.title).slice(0, 12);
      tried.push(`${e.name}:${r.status}:${results.length}`);
      if (results.length) return { search: true, q, engine: e.name, results, tried };
    } catch (err) { tried.push(`${e.name}:error`); }
  }
  return { search: true, q, engine: "", results: [], tried, error: "Search is busy right now." };
}

// ----- Live browsing: real sites shown inside the DialedUp Browser -----
// Sites tell your web browser "don't show me inside another site". This route fetches the page for a signed-in
// member and passes it on without that instruction, from this server's own address (never dialedup.lol, so a
// site can't touch DialedUp accounts). Pictures, styles and scripts still load straight from the real site.
const PASS_HOURS = 8;
async function passKey(env) {
  return crypto.subtle.importKey("raw", new TextEncoder().encode("du-browse:" + env.MAIL_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
async function makePass(env, uid) {
  const exp = String(Date.now() + PASS_HOURS * 3600000);
  return `${uid}.${exp}.${await makePassAt(env, uid, exp)}`;
}
async function checkPass(env, pass) {
  const [uid, exp, sig] = String(pass || "").split(".");
  if (!uid || !exp || !sig || !(Number(exp) > Date.now())) return null;
  const good = await makePassAt(env, uid, exp);
  return good === sig ? uid : null;
}
async function makePassAt(env, uid, exp) {
  return b64(new Uint8Array(await crypto.subtle.sign("HMAC", await passKey(env), new TextEncoder().encode(`${uid}.${exp}`)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
const htmlEsc = (v) => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const LIVE_HEADERS = (extra = {}) => ({
  "content-type": "text/html; charset=utf-8",
  // only DialedUp may show these pages, so nobody can use them to fake a site somewhere else
  "content-security-policy": "frame-ancestors https://dialedup.lol https://www.dialedup.lol https://dialed-up.github.io",
  "referrer-policy": "no-referrer", "cache-control": "private, max-age=120", "x-robots-tag": "noindex, nofollow", ...extra,
});

/** The little helper put into every live page: keeps links and searches inside the DialedUp Browser. */
function liveHelper(pass, base, origin) {
  const cfg = JSON.stringify({ p: pass, b: base, o: origin }).replace(/</g, "\\u003c");
  return `<script>(function(){var C=${cfg};
var W=C.o+"/web?t="+encodeURIComponent(C.p)+"&u=";
try{var B=new URL(C.b);history.replaceState(history.state,"",location.origin+B.pathname+B.search+B.hash)}catch(e){}
function abs(u){try{return new URL(u,C.b)}catch(e){return null}}
function go(u,newTab){var x=abs(u);if(!x||!/^https?:$/.test(x.protocol))return false;
 if(newTab){window.open(x.href,"_blank","noopener");return true}
 try{parent.postMessage({duNav:x.href},"*")}catch(e){}location.href=W+encodeURIComponent(x.href);return true}
try{parent.postMessage({duNav:C.b,duTitle:document.title||""},"*")}catch(e){}
addEventListener("load",function(){try{parent.postMessage({duNav:C.b,duTitle:document.title||""},"*")}catch(e){}});
document.addEventListener("click",function(e){if(e.button||e.metaKey||e.ctrlKey||e.shiftKey)return;
 var a=e.target&&e.target.closest&&e.target.closest("a[href]");if(!a)return;var h=a.getAttribute("href")||"";
 if(!h||h.charAt(0)==="#"||/^(javascript|mailto|tel|sms):/i.test(h))return;
 var x=abs(h),cur=abs(C.b);if(x&&cur&&x.origin===cur.origin&&x.pathname===cur.pathname&&x.search===cur.search&&x.hash)return;
 if(go(h,false)){e.preventDefault();e.stopImmediatePropagation()}},true);
document.addEventListener("submit",function(e){var f=e.target;if(!f||!f.getAttribute)return;
 var m=(f.getAttribute("method")||"get").toLowerCase(),act=abs(f.getAttribute("action")||C.b);if(!act)return;
 e.preventDefault();e.stopImmediatePropagation();
 if(m!=="get"){f.setAttribute("target","_blank");f.setAttribute("action",act.href);HTMLFormElement.prototype.submit.call(f);return}
 var fd=new FormData(f);if(e.submitter&&e.submitter.name)fd.append(e.submitter.name,e.submitter.value||"");
 act.search="";fd.forEach(function(v,k){if(typeof v==="string")act.searchParams.append(k,v)});go(act.href,false)},true);
var wo=window.open;window.open=function(u){if(u){var x=abs(u);if(x)return wo.call(window,x.href,"_blank","noopener")}return null};
})();</script>`;
}

/** A simple page from DialedUp (search results, errors) shown in the live browser. */
function livePage(title, inner, pass, origin, base) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${htmlEsc(title)}</title>
${liveHelper(pass, base, origin)}
<style>body{font:15px/1.5 Verdana,sans-serif;margin:0;color:#222;background:#fff}.wrap{max-width:720px;margin:0 auto;padding:14px 16px}
.logo{font:bold 22px Georgia,serif;color:#5b2a86;margin:4px 0 10px}form{display:flex;gap:6px}input{flex:1;font-size:16px;padding:8px 12px;border:2px solid #b9a3d9;border-radius:22px}
button{font-size:15px;padding:8px 14px;border-radius:22px;border:0;background:#6a2fb0;color:#fff;font-weight:bold}.r{margin:16px 0}.r a{font-size:17px;color:#1a0dab;text-decoration:none}
.r a:hover{text-decoration:underline}.u{color:#0b6e2e;font-size:12px;word-break:break-all}.s{color:#444;font-size:13px}.m{color:#777;font-size:12px}.ext{display:inline-block;margin-top:6px}</style></head>
<body><div class="wrap">${inner}</div></body></html>`;
}
function searchPage(d, pass, origin) {
  const q = d.q || "";
  const box = `<div class="logo">🔎 DialedUp Search</div><form action="https://www.google.com/search" method="get"><input name="q" value="${htmlEsc(q)}" placeholder="Search the web" autofocus><button>Search</button></form>`;
  if (!q) return livePage("DialedUp Search", box + `<p class="m">Search the whole web right here. Results come from Google when it allows it, or another search engine when it doesn't.</p>`, pass, origin, "https://www.google.com/");
  const list = d.results.length ? d.results.map((r) => `<div class="r"><a href="${htmlEsc(r.url)}">${htmlEsc(r.title)}</a><div class="u">${htmlEsc(r.url.replace(/^https?:\/\/(www\.)?/, "").slice(0, 90))}</div>${r.snippet ? `<div class="s">${htmlEsc(r.snippet)}</div>` : ""}</div>`).join("")
    : `<p>No results right now. Try again in a moment.</p>`;
  return livePage(`${q} - DialedUp Search`, box + `<p class="m">${d.engine ? `Results from ${htmlEsc(d.engine)}` : ""} · <a class="ext" href="https://www.google.com/search?q=${encodeURIComponent(q)}" target="_blank" rel="noopener">Open in real Google ↗</a></p>` + list,
    pass, origin, `https://www.google.com/search?q=${encodeURIComponent(q)}`);
}

// Code files from the site (app scripts) need the site's OK to run from another address, so they come through here too
const ASSET_TYPES = /^(text\/javascript|application\/(x-)?javascript|application\/json|application\/wasm|text\/css|font\/|application\/font|application\/x-font|image\/|application\/manifest\+json)/;
async function liveAsset(env, url) {
  const parts = url.pathname.split("/");   // ["", "a", pass, host, ...path]
  if (!(await checkPass(env, parts[2]))) return new Response("", { status: 401 });
  let target;
  try { target = new URL(`https://${parts[3]}/${parts.slice(4).join("/")}${url.search}`); } catch { return new Response("", { status: 400 }); }
  if (!okHost(target)) return new Response("", { status: 400 });
  const r = await fetch(target.toString(), { cf: { cacheTtl: 3600, cacheEverything: true }, headers: {
    "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1", accept: "*/*" } });
  const type = r.headers.get("content-type") || "";
  if (!ASSET_TYPES.test(type)) return new Response("", { status: r.ok ? 415 : r.status });
  if (Number(r.headers.get("content-length") || 0) > 15 * 1024 * 1024) return Response.redirect(target.toString(), 302);
  return new Response(r.body, { status: r.status, headers: { "content-type": type, "access-control-allow-origin": "*", "cache-control": "public, max-age=3600",
    "x-content-type-options": "nosniff" } });
}

// ----- YouTube: real YouTube pages (home, search, channels) read on the server, videos play in YouTube's own player -----
const YT_HOST = /^(www\.|m\.|music\.)?youtube\.com$|^youtu\.be$/i;
const txt = (t) => (t ? t.simpleText || (t.runs || []).map((r) => r.text).join("") || t.content || "" : "");
function ytVideos(data) {
  const out = [], seen = new Set();
  const walk = (o, depth) => {
    if (!o || typeof o !== "object" || depth > 40 || out.length >= 60) return;
    if (Array.isArray(o)) { for (const x of o) walk(x, depth + 1); return; }
    const v = o.videoRenderer || o.gridVideoRenderer || o.compactVideoRenderer || o.playlistVideoRenderer;
    if (v?.videoId && !seen.has(v.videoId)) {
      seen.add(v.videoId);
      out.push({ id: v.videoId, title: txt(v.title), channel: txt(v.ownerText || v.longBylineText || v.shortBylineText), len: txt(v.lengthText),
        views: txt(v.shortViewCountText || v.viewCountText), when: txt(v.publishedTimeText) });
    }
    const lk = o.lockupViewModel;
    if (lk?.contentId && /VIDEO/.test(lk.contentType || "") && !seen.has(lk.contentId)) {
      seen.add(lk.contentId);
      const md = lk.metadata?.lockupMetadataViewModel;
      const rows = (md?.metadata?.contentMetadataViewModel?.metadataRows || []).map((r) => (r.metadataParts || []).map((p) => p.text?.content).filter(Boolean).join(" · "));
      out.push({ id: lk.contentId, title: md?.title?.content || "", channel: rows[0] || "", views: rows[1] || "", len: "", when: "" });
    }
    const sh = o.shortsLockupViewModel || o.reelItemRenderer;
    const sid = sh?.onTap?.innertubeCommand?.reelWatchEndpoint?.videoId || sh?.videoId;
    if (sid && !seen.has(sid)) { seen.add(sid); out.push({ id: sid, title: sh.overlayMetadata?.primaryText?.content || txt(sh.headline) || "Short", channel: "", views: sh.overlayMetadata?.secondaryText?.content || "", len: "Short", when: "" }); }
    for (const k in o) if (k !== "videoRenderer") walk(o[k], depth + 1);
  };
  walk(data, 0);
  return out.filter((v) => /^[\w-]{11}$/.test(v.id));
}
const YT_STYLE = `<style>body{background:#0f0f0f;color:#f1f1f1}.wrap{max-width:1100px}.logo{color:#fff}.logo b{background:#6a2fb0;color:#fff;border-radius:8px;padding:0 7px;margin-right:4px}.logo small{font:12px Verdana;color:#aaa;margin-left:6px}
input{background:#121212;color:#fff;border-color:#303030}button{background:#272727}.chips{display:flex;gap:6px;flex-wrap:wrap;margin:10px 0}.chips a{background:#272727;color:#f1f1f1;padding:5px 12px;border-radius:8px;text-decoration:none;font-size:13px}
.g{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:16px 12px;margin-top:10px}.v{color:#f1f1f1;text-decoration:none;display:block}.th{position:relative;display:block}
.th img{width:100%;aspect-ratio:16/9;object-fit:cover;border-radius:12px;background:#222;display:block}.th i{position:absolute;right:6px;bottom:6px;background:rgba(0,0,0,.8);color:#fff;font:bold 12px Verdana;padding:1px 4px;border-radius:4px;font-style:normal}
.t{font-weight:bold;font-size:14px;line-height:1.3;margin:7px 0 3px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}.c,.m{color:#aaa;font-size:12px}.m a{color:#3ea6ff}
.pl{position:relative;width:100%;aspect-ratio:16/9;background:#000;border-radius:12px;overflow:hidden}.pl iframe{position:absolute;inset:0;width:100%;height:100%;border:0}</style>`;
const YT_CHIPS = ["Music", "Hip Hop", "House Music", "DJ Mixes", "Gaming", "News", "Sports", "Comedy", "Podcasts", "Movie Trailers", "90s Hits", "Live"];
function ytShell(title, inner, pass, origin, base, q = "") {
  const box = `<div class="logo"><b>▶</b>YouTube<small>via DialedUp</small></div><form action="https://www.youtube.com/results" method="get"><input name="search_query" value="${htmlEsc(q)}" placeholder="Search YouTube"><button>🔎</button></form>
    <div class="chips">${YT_CHIPS.map((c) => `<a href="https://www.youtube.com/results?search_query=${encodeURIComponent(c)}">${htmlEsc(c)}</a>`).join("")}</div>`;
  return livePage(title, box + inner, pass, origin, base).replace("</head>", YT_STYLE + "</head>");
}
const ytGrid = (vids) => `<div class="g">${vids.map((v) => `<a class="v" href="https://www.youtube.com/watch?v=${v.id}"><span class="th"><img src="https://i.ytimg.com/vi/${v.id}/mqdefault.jpg" alt="" loading="lazy">${v.len ? `<i>${htmlEsc(v.len)}</i>` : ""}</span>
  <div class="t">${htmlEsc(v.title)}</div><div class="c">${htmlEsc(v.channel)}</div><div class="c">${htmlEsc([v.views, v.when].filter(Boolean).join(" · "))}</div></a>`).join("")}</div>`;
async function ytFetch(u) {
  const r = await fetch(u, { cf: { cacheTtl: 600, cacheEverything: true }, headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36",
    "accept-language": "en-US,en;q=0.9", cookie: "CONSENT=YES+1; SOCS=CAI" } });
  const h = await r.text();
  const m = h.match(/ytInitialData\s*=\s*(\{[\s\S]*?\});\s*<\/script>/) || h.match(/ytInitialData"\]\s*=\s*(\{[\s\S]*?\});/);
  let data = null;
  try { data = m ? JSON.parse(m[1]) : null; } catch {}
  const title = (h.match(/<title>([^<]*)<\/title>/) || [])[1] || "YouTube";
  return { data, title: title.replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"'), status: r.status };
}
async function youtubePage(target, pass, origin) {
  let id = null;
  if (/^youtu\.be$/i.test(target.hostname)) id = target.pathname.slice(1, 12);
  else if (target.pathname === "/watch") id = target.searchParams.get("v");
  else { const m = target.pathname.match(/^\/(shorts|live|embed)\/([\w-]{11})/); if (m) id = m[2]; }
  if (id && /^[\w-]{11}$/.test(id)) {
    const { data, title } = await ytFetch(`https://www.youtube.com/watch?v=${id}`).catch(() => ({}));
    const more = data ? ytVideos(data).filter((v) => v.id !== id).slice(0, 24) : [];
    const name = (title || "").replace(/ - YouTube$/, "");
    return ytShell(name || "YouTube", `<div class="pl"><iframe src="https://www.youtube-nocookie.com/embed/${id}?autoplay=1&playsinline=1&rel=0" allow="autoplay; encrypted-media; fullscreen; picture-in-picture" allowfullscreen></iframe></div>
      <h2 style="font-size:18px;margin:10px 0 4px">${htmlEsc(name)}</h2><div class="m"><a href="https://www.youtube.com/watch?v=${id}" target="_blank" rel="noopener">Open on YouTube ↗</a></div>
      ${more.length ? `<h3 style="font-size:15px;margin:16px 0 0">Up next</h3>${ytGrid(more)}` : ""}`, pass, origin, `https://www.youtube.com/watch?v=${id}`);
  }
  const q = target.pathname === "/results" ? (target.searchParams.get("search_query") || target.searchParams.get("q") || "").slice(0, 200) : "";
  const page = target.pathname === "/" || target.pathname === "" ? "https://www.youtube.com/results?search_query=" + encodeURIComponent("popular music videos")
    : `https://www.youtube.com${target.pathname}${target.search}`;
  const { data, title } = await ytFetch(page).catch(() => ({}));
  const vids = data ? ytVideos(data) : [];
  const head = q ? `Results for “${htmlEsc(q)}”` : target.pathname === "/" ? "Popular right now" : htmlEsc((title || "").replace(/ - YouTube$/, ""));
  return ytShell(q ? `${q} - YouTube` : "YouTube", `<h3 style="font-size:16px;margin:6px 0 0">${head}</h3>` +
    (vids.length ? ytGrid(vids) : `<p class="c">YouTube didn't send any videos for this page. <a href="${htmlEsc(target.href)}" target="_blank" rel="noopener" style="color:#3ea6ff">Open it on YouTube ↗</a></p>`),
    pass, origin, target.href, q);
}

async function liveBrowse(env, url, pass) {
  const origin = url.origin;
  let target;
  try { target = new URL(url.searchParams.get("u") || ""); } catch { return new Response("Bad address", { status: 400 }); }
  if (YT_HOST.test(target.hostname)) return new Response(await youtubePage(target, pass, origin), { headers: LIVE_HEADERS() });
  // Google / search engines: DialedUp's own search page with real results (Google blocks servers from its own page)
  if (/(^|\.)(google\.[a-z.]+|bing\.com|duckduckgo\.com|search\.yahoo\.com)$/i.test(target.hostname) && /^\/(search|html\/?|lite\/?|webhp)?$/.test(target.pathname)) {
    const q = (target.searchParams.get("q") || target.searchParams.get("p") || "").trim().slice(0, 200);
    return new Response(searchPage(q ? await webSearch(q) : { q: "", results: [] }, pass, origin), { headers: LIVE_HEADERS() });
  }
  const oops = (why) => new Response(livePage("Can't show this page", `<div class="logo">🌐 Hmm…</div><p>${htmlEsc(why)}</p><p><a class="ext" href="${htmlEsc(target.href)}" target="_blank" rel="noopener">Open ${htmlEsc(target.hostname)} in a new tab ↗</a></p>`, pass, origin, target.href), { headers: LIVE_HEADERS() });
  let res = null, cur = target;
  try {
    for (let hop = 0; hop < 6; hop++) {
      if (!okHost(cur)) return oops("That address can't be opened.");
      res = await fetch(cur.toString(), { redirect: "manual", headers: {
        "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8", "accept-language": "en-US,en;q=0.9", "upgrade-insecure-requests": "1" } });
      const loc = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && loc) { cur = new URL(loc, cur); continue; }
      break;
    }
  } catch { return oops(`${target.hostname} didn't answer.`); }
  if (!res) return oops("Too many redirects.");
  const type = res.headers.get("content-type") || "";
  // Not a web page (picture, PDF, file): let the browser get it straight from the site
  if (!/text\/html|application\/xhtml/.test(type)) return Response.redirect(cur.toString(), 302);
  if (res.status >= 400 && res.status !== 404) return oops(`${cur.hostname} won't let DialedUp's browser in right now (error ${res.status}). It opens fine in a new tab.`);
  const base = cur.toString();
  const viaUs = (v) => {
    try { const u = new URL(v, base); return u.protocol === "https:" ? `${origin}/a/${pass}/${u.host}${u.pathname}${u.search}` : v; } catch { return v; }
  };
  let injected = false;
  const inject = liveHelper(pass, base, origin);
  const out = new HTMLRewriter()
    .on('meta[http-equiv]', { element(e) { if (/content-security-policy|refresh/i.test(e.getAttribute("http-equiv") || "")) e.remove(); } })
    .on("base", { element(e) { e.remove(); } })
    .on("head", { element(e) { e.prepend(`<base href="${htmlEsc(base)}">` + inject, { html: true }); injected = true; } })
    .on("body", { element(e) { if (!injected) { e.prepend(`<base href="${htmlEsc(base)}">` + inject, { html: true }); injected = true; } } })
    .on("a[target], form[target]", { element(e) { e.removeAttribute("target"); } })
    .on("link[rel=manifest], link[rel=serviceworker]", { element(e) { e.remove(); } })
    .on("[integrity]", { element(e) { e.removeAttribute("integrity"); } })
    // app code: module scripts and anything marked crossorigin
    .on("script[src]", { element(e) { if ((e.getAttribute("type") || "") === "module" || e.hasAttribute("crossorigin")) e.setAttribute("src", viaUs(e.getAttribute("src"))); } })
    .on("link[href]", { element(e) { const rel = (e.getAttribute("rel") || "").toLowerCase();
      if (rel === "modulepreload" || (e.hasAttribute("crossorigin") && /stylesheet|preload/.test(rel))) e.setAttribute("href", viaUs(e.getAttribute("href"))); } })
    .transform(new Response(res.body, { status: 200, headers: { "content-type": type } }));
  return new Response(out.body, { status: res.status === 404 ? 404 : 200, headers: LIVE_HEADERS() });
}

// ----- Email nudges: "jerry sent you an IM" when you're away, and the owner's Letter to Everyone -----
// Sent with Resend (free plan). Nothing is sent until the RESEND_KEY secret is added to this Worker.
// Each member gets at most one nudge a day, and every email has a one-tap unsubscribe link.
const OWNER_UID = "Dh35JEPVTiWIB96X03RGeiVmQN03";
const MAIL_FROM = "DialedUp <hello@dialedup.lol>";
const SITE = "https://dialedup.lol/";
const realEmail = (e) => typeof e === "string" && /^[^\s@]{1,64}@[^\s@]+\.[a-z]{2,}$/i.test(e) && e.length <= 100 && !/@users\.buddychat\.app$/i.test(e);

async function unsubSig(env, uid) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode("du-unsub:" + env.MAIL_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(uid)))].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}
/** Remembers a member's email (sealed) so the server can send them nudges. Only writes when it changed. */
async function rememberEmail(env, uid, email) {
  if (!realEmail(email)) return false;
  email = email.trim().toLowerCase();
  const old = await env.SUBS.get(`em:${uid}`);
  if (old && (await unseal(env, old)) === email) return true;
  await env.SUBS.put(`em:${uid}`, await seal(env, email));
  return true;
}
function emailHTML(heading, lines, button, unsubURL) {
  const e = (v) => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<!doctype html><html><body style="margin:0;background:#efe7fb;font-family:Verdana,Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#efe7fb;padding:24px 0"><tr><td align="center">
<table width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#fff;border-radius:14px;overflow:hidden;border:1px solid #d9c9f2">
<tr><td style="background:linear-gradient(90deg,#5b2a86,#8a4fd1);background-color:#6a2fb0;color:#fff;padding:14px 20px;font:bold 20px Georgia,serif">DialedUp</td></tr>
<tr><td style="padding:22px 20px;color:#222;font-size:15px;line-height:1.5"><p style="font:bold 18px Verdana,sans-serif;margin:0 0 12px">${e(heading)}</p>
${lines.map((l) => `<p style="margin:0 0 10px;white-space:pre-wrap">${e(l)}</p>`).join("")}
<p style="margin:20px 0 6px"><a href="${SITE}" style="background:#6a2fb0;color:#fff;text-decoration:none;padding:11px 20px;border-radius:22px;font-weight:bold;display:inline-block">${e(button)}</a></p></td></tr>
<tr><td style="padding:12px 20px;background:#f6f1ff;color:#888;font-size:11px">You're getting this because you have a DialedUp account. <a href="${unsubURL}" style="color:#888">Stop these emails</a></td></tr>
</table></td></tr></table></body></html>`;
}
async function sendEmail(env, origin, uid, subject, heading, lines, button) {
  if (!env.RESEND_KEY) return "no key";
  if (await env.SUBS.get(`nomail:${uid}`)) return "unsubscribed";
  const sealed = await env.SUBS.get(`em:${uid}`);
  const to = sealed && (await unseal(env, sealed));
  if (!realEmail(to)) return "no email";
  const unsubURL = `${origin}/unsub?u=${uid}&s=${await unsubSig(env, uid)}`;
  const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { authorization: `Bearer ${env.RESEND_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ from: MAIL_FROM, to: [to], subject, html: emailHTML(heading, lines, button, unsubURL),
      text: `${heading}\n\n${lines.join("\n\n")}\n\n${button}: ${SITE}\n\nStop these emails: ${unsubURL}`,
      headers: { "List-Unsubscribe": `<${unsubURL}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } }) });
  return r.ok ? "sent" : `error ${r.status}`;
}
/** "You've got something waiting": at most once a day, only when they're not around to see it. */
async function nudgeByEmail(env, origin, to, them, hasPhoneAlerts, subject, heading, lines) {
  if (!env.RESEND_KEY) return "no key";
  if (them.signedOn === true) return "online";
  const away = typeof them.lastSeen === "number" ? Date.now() - them.lastSeen : null;
  // phone alerts already reach them if they were around recently; otherwise email after 12 hours away
  if (away === null ? hasPhoneAlerts : away < (hasPhoneAlerts ? 36 : 12) * 3600000) return "recently active";
  if (await env.SUBS.get(`mailed:${to}`)) return "already emailed today";
  const res = await sendEmail(env, origin, to, subject, heading, lines, "Sign On to DialedUp");
  if (res === "sent") await env.SUBS.put(`mailed:${to}`, "1", { expirationTtl: 22 * 3600 });
  return res;
}

export default {
  async fetch(req, env, ctx) {
    if (req.method === "OPTIONS") return new Response(null, { headers: cors(req) });
    const ac = (req.headers.get("x-du-appcheck") || "").slice(0, 2000);
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/") return json(req, { ok: true, service: "DialedUp push" });

    // ----- Files people send in IMs (up to 25 MB, kept 24 hours) -----
    if (req.method === "GET" && url.pathname === "/unsub") {
      const u = url.searchParams.get("u") || "";
      const page = (msg) => new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>DialedUp</title>
<body style="font:16px Verdana,sans-serif;background:#efe7fb;text-align:center;padding:40px 16px"><h2 style="color:#5b2a86">DialedUp</h2><p>${msg}</p><p><a href="${SITE}" style="color:#5b2a86">Go to DialedUp</a></p></body>`, { headers: { "content-type": "text/html; charset=utf-8" } });
      if (!/^[A-Za-z0-9]{10,40}$/.test(u) || url.searchParams.get("s") !== (await unsubSig(env, u))) return page("That link didn't work.");
      await env.SUBS.put(`nomail:${u}`, "1");
      return page("You won't get any more emails from DialedUp. You can turn them back on any time in DialedUp under File → 📧 My Email.");
    }
    if (req.method === "POST" && url.pathname === "/unsub") return new Response("ok");   // one-click unsubscribe from mail apps
    if (req.method === "GET" && url.pathname.startsWith("/a/")) {
      try { return await liveAsset(env, url); } catch { return new Response("", { status: 502 }); }
    }
    if (req.method === "GET" && url.pathname === "/web") {
      const who = await checkPass(env, url.searchParams.get("t"));
      if (!who) return new Response(livePage("Sign on again", `<div class="logo">🔒 Browsing pass expired</div><p>Close and reopen the DialedUp Browser to keep browsing.</p>`, "", url.origin, "https://dialedup.lol/"), { status: 401, headers: LIVE_HEADERS() });
      const minute = Math.floor(Date.now() / 60000), hk = "w:" + who + ":" + minute;
      readHits.set(hk, (readHits.get(hk) || 0) + 1);
      if (readHits.size > 5000) readHits.clear();
      if (readHits.get(hk) > 60) return new Response("Slow down a little.", { status: 429, headers: LIVE_HEADERS() });
      try { return await liveBrowse(env, url, url.searchParams.get("t")); }
      catch { return new Response(livePage("Oops", "<p>Couldn't load that page.</p>", url.searchParams.get("t"), url.origin, "https://dialedup.lol/"), { headers: LIVE_HEADERS() }); }
    }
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
      // Google (and other search engines): DialedUp's own search page with real results
      if (/(^|\.)(google\.[a-z.]+|bing\.com|duckduckgo\.com|search\.yahoo\.com)$/i.test(target.hostname)) {
        const q = (target.searchParams.get("q") || target.searchParams.get("p") || "").trim().slice(0, 200);
        if (!q || !/\/(search|html|lite)?\/?$/.test(target.pathname)) return json(req, { search: true, q: "", results: [] });
        return json(req, await webSearch(q));
      }
      try { return json(req, await readPage(target)); }
      catch (e) { return json(req, { error: "Couldn't load that page." }, 200); }
    }

    // ----- Remember your email for nudges (yours only: read with your own sign-in) -----
    if (url.pathname === "/remember-email") {
      let email = null;
      const look = await identity("lookup", { idToken: token }, ac).then((r) => (r.ok ? r.json() : null)).catch(() => null);
      const acct = look?.users?.[0];
      if (!acct || acct.localId !== me) return json(req, { error: "not signed in" }, 401);
      if (realEmail(acct.email) && acct.emailVerified) email = acct.email;
      if (!email) { const saved = await dbGet(`emails/${me}/email`, token, "", ac); if (saved.ok && realEmail(saved.val)) email = saved.val; }
      if (body.on === true) await env.SUBS.delete(`nomail:${me}`);
      if (body.on === false) await env.SUBS.put(`nomail:${me}`, "1");
      const ok = email ? await rememberEmail(env, me, email) : false;
      let test = null;
      if (body.test === true) {
        if (await overLimit(env, me)) return json(req, { error: "slow down" }, 429);
        test = !ok ? "no email" : await sendEmail(env, url.origin, me, "✅ DialedUp email test", "It works!",
          ["This is a test email from DialedUp. When a homie IMs you or sends you mail while you're away, you'll get a quick email like this so you never miss it."], "Open DialedUp");
      }
      return json(req, { ok, emails: !(await env.SUBS.get(`nomail:${me}`)), ready: !!env.RESEND_KEY, test });
    }
    // ----- Owner: bring everyone's saved emails over, and email a Letter to Everyone -----
    if (url.pathname === "/owner-emails" || url.pathname === "/announce-email") {
      if (me !== OWNER_UID) return json(req, { error: "owner only" }, 403);
      const all = await dbGet("emails", token, "", ac);   // only the owner's sign-in can read this
      if (!all.ok) return json(req, { error: "not signed in" }, 401);
      let saved = 0;
      for (const [uid, v] of Object.entries(all.val || {})) if (/^[A-Za-z0-9]{10,40}$/.test(uid) && (await rememberEmail(env, uid, v?.email))) saved++;
      if (url.pathname === "/owner-emails") return json(req, { ok: true, saved, ready: !!env.RESEND_KEY });
      const subject = clip(body.subject, 120), text = String(body.text || "").slice(0, 4000);
      if (!subject || !text) return json(req, { error: "empty" }, 400);
      if (!env.RESEND_KEY) return json(req, { error: "email isn't set up yet" }, 503);
      const list = (await env.SUBS.list({ prefix: "em:" })).keys.map((k) => k.name.slice(3)).filter((u) => u !== OWNER_UID);
      ctx.waitUntil((async () => {
        for (const uid of list) {
          await sendEmail(env, url.origin, uid, `📣 ${subject}`, subject, [text], "Open DialedUp").catch(() => {});
          await new Promise((r) => setTimeout(r, 600));   // Resend allows about 2 a second
        }
      })());
      return json(req, { ok: true, emailing: list.length });
    }

    // ----- A browsing pass for live browsing (good for a few hours) -----
    if (url.pathname === "/browse-pass") {
      if (!(verified.get(token) > Date.now())) {
        const check = await dbGet(`users/${me}/screenName`, token, "", ac);
        if (!check.ok) return json(req, { error: "not signed in" }, 401);
        verified.set(token, Date.now() + 10 * 60000);
      }
      return json(req, { pass: await makePass(env, me), hours: PASS_HOURS, web: `${url.origin}/web` });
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
      // Not around? An email nudge too (at most once a day)
      ctx.waitUntil((async () => {
        const name = clip((await dbGet(`names/${me}`, token, "", ac)).val || "A homie", 24);
        const email = body.kind === "im"
          ? { subject: `💬 ${name} sent you an IM on DialedUp`, heading: `${name} sent you an Instant Message`, lines: [`“${clip(note.body, 140)}”`, "They're waiting on your reply. Sign on to DialedUp to chat back."] }
          : { subject: `📬 You've got mail from ${name}`, heading: "You've got mail!", lines: [note.body, "Sign on to DialedUp to read it."] };
        out.email = await nudgeByEmail(env, url.origin, to, v, out.phones > 0, email.subject, email.heading, email.lines).catch(() => "error");
        await log(out);
      })());
      return json(req, { ok: true, ...out });
    }
    return json(req, { error: "not found" }, 404);
  },
};
