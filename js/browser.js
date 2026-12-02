// The DialedUp Browser: a web browser window inside DialedUp.
// Sites that allow it load right in the window. Big sites (CNN, ESPN, NYT…) refuse to be shown inside
// other sites, so those open in "reader view": the DialedUp server fetches the real page and the window
// shows its text, pictures, links and search boxes (no scripts, logins or ads). ↗ opens the full real site.
import { openWindow, getWindow, setTitle, esc } from "./wm.js";
import { addFavorite } from "./extras.js";

// Sites known to load fine inside the window.
const frameFriendly = [
  /(^|\.)wikipedia\.org$/i, /(^|\.)wikimedia\.org$/i, /^www\.youtube-nocookie\.com$/i, /^www\.openstreetmap\.org$/i,
  /(^|\.)archive\.org$/i, /^dialed-up\.github\.io$/i, /^bandcamp\.com$/i, /^w\.soundcloud\.com$/i, /^player\.vimeo\.com$/i, /^player\.twitch\.tv$/i,
];

const SERVER = "https://dialedup-push.stickyarcadecloud.workers.dev";
const READER = SERVER + "/read";
const SEARCH = (q) => "https://www.google.com/search?q=" + encodeURIComponent(q);

// Live browsing: real sites load through DialedUp's server (from its own separate address) with a browsing pass.
let pass = null, passUntil = 0;
async function browsePass() {
  if (pass && Date.now() < passUntil) return pass;
  const { auth, appCheckToken } = await import("./firebase.js");
  if (!auth.currentUser) return null;
  const token = await auth.currentUser.getIdToken();
  const r = await fetch(SERVER + "/browse-pass", { method: "POST", headers: { "content-type": "application/json", "x-du-appcheck": await appCheckToken() }, body: JSON.stringify({ token }) });
  const d = await r.json().catch(() => null);
  if (!d?.pass) return null;
  pass = d.pass; passUntil = Date.now() + (d.hours || 8) * 3600000 - 10 * 60000;
  return pass;
}
const liveURL = (p, url) => `${SERVER}/web?t=${encodeURIComponent(p)}&u=${encodeURIComponent(url)}`;

/** Asks the DialedUp server for a page's readable parts. */
async function fetchReader(url) {
  const { auth, appCheckToken } = await import("./firebase.js");
  if (!auth.currentUser) return { error: "Sign on to browse." };
  const token = await auth.currentUser.getIdToken();
  const r = await fetch(READER, { method: "POST", headers: { "content-type": "application/json", "x-du-appcheck": await appCheckToken() },
    body: JSON.stringify({ u: url, token }) });
  return r.json().catch(() => ({ error: "Couldn't load that page." }));
}

// Rebuilds the page from scratch with only safe pieces: nothing from the site can run code here.
const KEEP_TAGS = new Set(["P", "H1", "H2", "H3", "H4", "H5", "H6", "A", "IMG", "UL", "OL", "LI", "BLOCKQUOTE", "PRE", "CODE", "EM", "STRONG", "B", "I", "U", "BR", "HR",
  "FIGURE", "FIGCAPTION", "TABLE", "THEAD", "TBODY", "TR", "TD", "TH", "DIV", "SPAN", "SMALL", "SUP", "SUB", "DL", "DT", "DD", "TIME", "PICTURE", "FORM", "INPUT", "BUTTON", "LABEL",
  "ARTICLE", "MAIN", "SECTION"]);
const webURL = (v) => { try { const u = new URL(v); return /^https?:$/.test(u.protocol) ? u.toString() : ""; } catch { return ""; } };
function cleanCopy(src, out) {
  for (const n of src.childNodes) {
    if (n.nodeType === 3) { out.appendChild(document.createTextNode(n.nodeValue)); continue; }
    if (n.nodeType !== 1) continue;
    if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|IFRAME|OBJECT|EMBED|SVG|SELECT|TEXTAREA|TITLE)$/i.test(n.tagName)) continue;
    if (!KEEP_TAGS.has(n.tagName)) { cleanCopy(n, out); continue; }
    const tag = ["ARTICLE", "MAIN", "SECTION", "PICTURE"].includes(n.tagName) ? "DIV" : n.tagName;
    const el = document.createElement(tag);
    if (tag === "A") { const h = webURL(n.getAttribute("href")); if (h) el.setAttribute("href", h); }
    if (tag === "IMG") {
      const s = webURL(n.getAttribute("src"));
      if (!s) continue;
      el.src = s; el.alt = (n.getAttribute("alt") || "").slice(0, 200); el.loading = "lazy"; el.referrerPolicy = "no-referrer";
      el.onerror = () => el.remove();
    }
    if (tag === "FORM") { el.dataset.action = webURL(n.getAttribute("action")) || ""; el.dataset.method = n.getAttribute("method") === "post" ? "post" : "get"; }
    if (tag === "INPUT" || tag === "BUTTON") {
      const t = n.getAttribute("type");
      if (!["text", "search", "hidden", "submit"].includes(t)) continue;
      el.type = t;
      for (const a of ["name", "value", "placeholder"]) if (n.getAttribute(a) != null) el.setAttribute(a, n.getAttribute(a).slice(0, 300));
      if (t === "text" || t === "search") { el.autocomplete = "off"; el.dataset.noAltcaps = ""; }
    }
    if (tag !== "IMG" && tag !== "INPUT") cleanCopy(n, el);
    out.appendChild(el);
  }
}

/** Search results link through DuckDuckGo's redirect: go straight to the real page instead. */
function unwrap(href) {
  try { const u = new URL(href); if (/duckduckgo\.com$/.test(u.hostname) && u.pathname === "/l/" && u.searchParams.get("uddg")) return u.searchParams.get("uddg"); } catch {}
  return href;
}

const startLinks = [
  ["📰", "CNN", "https://www.cnn.com"], ["📰", "NBC News", "https://www.nbcnews.com"], ["📰", "New York Times", "https://www.nytimes.com"],
  ["📻", "NPR", "https://www.npr.org"], ["🌍", "BBC", "https://www.bbc.com/news"], ["🏀", "ESPN", "https://www.espn.com"],
  ["▶️", "YouTube", "https://www.youtube.com/"], ["🔎", "Google", "https://www.google.com/"], ["📚", "Wikipedia", "https://en.wikipedia.org/wiki/AOL"], ["🗺", "Maps", "https://www.openstreetmap.org"],
  ["🎵", "SoundCloud", "https://soundcloud.com"], ["🛒", "Amazon", "https://www.amazon.com"], ["🌤", "Weather.gov", "https://www.weather.gov"],
];

/** Official "embed" versions of sites that allow being shown inside DialedUp. Returns the embed address, or null. */
export function embedFor(url) {
  let u;
  try { u = new URL(url, location.href); } catch { return null; }
  const h = u.hostname.replace(/^www\.|^m\./, "");
  const parts = u.pathname.split("/").filter(Boolean);
  // YouTube videos, Shorts and youtu.be links
  const yt = h === "youtu.be" ? parts[0] : (/(^|\.)youtube\.com$/.test(h) ? (u.searchParams.get("v") || (["shorts", "embed", "live"].includes(parts[0]) ? parts[1] : null)) : null);
  if (yt && /^[\w-]{6,20}$/.test(yt)) return `https://www.youtube-nocookie.com/embed/${yt}?autoplay=1&playsinline=1&rel=0`;
  if (h === "open.spotify.com" && /^(track|album|playlist|episode|show|artist)$/.test(parts[0]) && parts[1]) return `https://open.spotify.com/embed/${parts[0]}/${parts[1]}`;
  if (h === "soundcloud.com" && parts.length >= 2) return `https://w.soundcloud.com/player/?url=${encodeURIComponent(u.origin + u.pathname)}&auto_play=true&visual=true`;
  if (h === "twitch.tv" && parts[0] && !["directory", "videos", "p", "settings"].includes(parts[0]))
    return parts[1] === "videos" || parts[0] === "videos" ? null : `https://player.twitch.tv/?channel=${encodeURIComponent(parts[0])}&parent=${location.hostname}`;
  if (h === "vimeo.com" && /^\d+$/.test(parts[0] || "")) return `https://player.vimeo.com/video/${parts[0]}?autoplay=1`;
  if (h === "tiktok.com" && parts[1] === "video" && /^\d+$/.test(parts[2] || "")) return `https://www.tiktok.com/embed/v2/${parts[2]}`;
  if (h === "instagram.com" && ["p", "reel", "tv"].includes(parts[0]) && parts[1]) return `https://www.instagram.com/${parts[0]}/${parts[1]}/embed`;
  if ((h === "google.com" || h === "maps.google.com") && (parts[0] === "maps" || h === "maps.google.com")) {
    const q = parts[1] === "place" || parts[1] === "search" ? decodeURIComponent(parts[2] || "").replace(/\+/g, " ") : u.searchParams.get("q");
    if (q) return `https://maps.google.com/maps?q=${encodeURIComponent(q)}&output=embed`;
  }
  // Wikipedia: the phone-friendly version
  if (/(^|\.)wikipedia\.org$/.test(u.hostname) && !u.hostname.includes(".m.")) {
    u.hostname = u.hostname.replace(".wikipedia.org", ".m.wikipedia.org");
    return u.toString();
  }
  return null;
}

const embeddable = (url) => embedFor(url) || url;

const canFrame = (url) => {
  try {
    const u = new URL(url, location.href);
    if (u.origin === location.origin) return true;
    if (embedFor(url)) return true;
    return frameFriendly.some((re) => re.test(u.hostname));
  } catch { return false; }
};

/** YouTube's home page and searches can't be shown inside other sites: send those to the DialedUp YouTube window. */
const isYouTubeHome = (url) => { try { const u = new URL(url); return /(^|\.)youtube\.com$/.test(u.hostname) && !embedFor(url); } catch { return false; } };

let count = 0;
export function openBrowser(url = "", meta = {}) {
  const full = url && !/^https?:\/\//i.test(url) && !url.startsWith("/") && !url.startsWith("home.html") ? "https://" + url : url;
  if (full && (isYouTubeHome(full) || /youtube-nocookie/.test(embedFor(full) || ""))) { import("./youtube.js").then((m) => m.openYouTube(full)); return; }
  const id = "browser"; // one browser window; new links load in it
  const existing = getWindow(id);
  if (existing) { existing.navigate(url, meta); existing.el.classList.remove("minimized"); return; }
  const hist = [];
  let pos = -1;
  openWindow(id, {
    title: "DialedUp Browser", icon: "🌍", width: 560, height: 520, keyword: "browser",
    render(body, win) {
      body.classList.add("browser-body");
      body.innerHTML = `
        <div class="br-bar">
          <button data-b="back" title="Back">◀<span>Back</span></button><button data-b="fwd" title="Forward">▶<span>Forward</span></button>
          <button data-b="reload" title="Reload">⟳<span>Reload</span></button><button data-b="home" title="Start Page">🏠<span>Start</span></button>
          <form class="br-form"><input class="br-url" placeholder="Type a web address or search" autocomplete="off" inputmode="url"><button class="btn small-btn">Go</button></form>
          <button data-b="fav" title="Add to Favorites">❤️<span>Save</span></button><button data-b="out" title="Open in a new tab">↗<span>New Tab</span></button>
        </div>
        <div class="br-view"></div>
        <div class="br-status small"><span class="br-msg">Done</span></div>`;
      const view = body.querySelector(".br-view");
      const urlBox = body.querySelector(".br-url");
      const msg = body.querySelector(".br-msg");

      let loadSeq = 0;
      const render = (entry) => {
        const { url, meta } = entry;
        urlBox.value = url || "";
        if (!url) {
          setTitle(id, "DialedUp Browser — Start Page");
          view.innerHTML = `<div class="br-start"><h3>🌍 DialedUp Start Page</h3><p class="small muted">Pick a site or type an address above.</p>
            <div class="br-tiles">${startLinks.map(([ic, n, u]) => `<button data-go="${esc(u)}"><span>${ic}</span>${esc(n)}</button>`).join("")}</div></div>`;
          view.querySelectorAll("[data-go]").forEach((b) => (b.onclick = () => navigate(b.dataset.go)));
          msg.textContent = "Done";
          return;
        }
        let host = "";
        try { host = new URL(url).hostname.replace(/^www\./, ""); } catch {}
        setTitle(id, `DialedUp Browser — ${meta?.title ? meta.title.slice(0, 40) : host}`);
        if (canFrame(url)) {
          msg.textContent = "Loading…";
          view.innerHTML = `<iframe src="${esc(embeddable(url))}" referrerpolicy="no-referrer-when-downgrade"
            allow="autoplay; encrypted-media; fullscreen; picture-in-picture" allowfullscreen></iframe>`;
          view.querySelector("iframe").onload = () => (msg.textContent = "Done");
        } else if (entry.reader) {
          readerView(url, host, meta);
        } else {
          liveView(url, host, meta);
        }
      };

      const liveView = async (url, host, meta) => {
        const my = ++loadSeq;
        msg.textContent = `Dialing up ${host}…`;
        view.innerHTML = `<div class="br-loading"><div class="br-site">🌐</div><p class="small muted">Dialing up ${esc(host)}…</p></div>`;
        let p = null;
        try { p = await browsePass(); } catch {}
        if (my !== loadSeq) return;
        if (!p) { readerView(url, host, meta); return; }
        view.innerHTML = `<iframe class="br-live" src="${esc(liveURL(p, url))}" referrerpolicy="no-referrer"
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals"
          allow="autoplay; encrypted-media; fullscreen; picture-in-picture; clipboard-write" allowfullscreen></iframe>`;
        view.querySelector("iframe").onload = () => { if (my === loadSeq) msg.innerHTML = `Done · <a href="#" data-reader>📖 Text-only view</a>`;
          msg.querySelector("[data-reader]")?.addEventListener("click", (e) => { e.preventDefault(); if (hist[pos]) { hist[pos].reader = true; render(hist[pos]); } }); };
      };
      // The page inside tells us where it went, so the address bar and Back button keep up
      const onLive = (e) => {
        if (e.origin !== SERVER || !e.data?.duNav || !getWindow(id)) return;
        const frame = view.querySelector("iframe.br-live");
        if (!frame || e.source !== frame.contentWindow) return;
        const u = String(e.data.duNav);
        if (!/^https?:\/\//.test(u)) return;
        if (hist[pos] && hist[pos].url !== u) { hist.splice(pos + 1); hist.push({ url: u, meta: {} }); pos = hist.length - 1; }
        urlBox.value = u;
        let h = ""; try { h = new URL(u).hostname.replace(/^www\./, ""); } catch {}
        setTitle(id, `DialedUp Browser — ${String(e.data.duTitle || h).slice(0, 40)}`);
      };
      window.addEventListener("message", onLive);

      const readerView = async (url, host, meta) => {
        const my = ++loadSeq;
        if (/(^|\.)google\.[a-z.]+$/.test(host)) { fallbackCard(url, host, meta, ""); return; }
        msg.textContent = `Loading ${host}…`;
        view.innerHTML = `<div class="br-loading"><div class="br-site">🌐</div><p class="small muted">Dialing up ${esc(host)}…</p></div>`;
        let d;
        try { d = await fetchReader(url); } catch { d = { error: "Couldn't reach DialedUp's browser server." }; }
        if (my !== loadSeq) return;
        if (!d || d.error || !d.html) { fallbackCard(url, host, meta, d?.error); return; }
        const tmp = new DOMParser().parseFromString(`<body>${d.html}</body>`, "text/html");
        const page = document.createElement("div");
        page.className = "br-reader";
        cleanCopy(tmp.body, page);
        if ((page.textContent || "").trim().length < 40) { fallbackCard(url, host, meta, "This page needs the full site to work."); return; }
        let realHost = host;
        try { realHost = new URL(d.url).hostname.replace(/^www\./, ""); } catch {}
        view.innerHTML = `<div class="br-rbar small"><span>📖 Text-only view of <b>${esc(d.site || realHost)}</b> · <a href="#" data-live>Live view</a></span><a href="${esc(webURL(d.url) || url)}" target="_blank" rel="noopener">Full site ↗</a></div>`;
        view.querySelector("[data-live]").onclick = (e) => { e.preventDefault(); if (hist[pos]) { hist[pos].reader = false; render(hist[pos]); } };
        if (d.title) { const h = document.createElement("div"); h.className = "br-rtitle"; h.textContent = d.title; view.appendChild(h); }
        view.appendChild(page);
        view.scrollTop = 0;
        if (d.url && d.url !== url && hist[pos]) { hist[pos].url = d.url; urlBox.value = d.url; }
        setTitle(id, `DialedUp Browser — ${(d.title || realHost).slice(0, 40)}`);
        msg.textContent = "Done";
        // Links open right here in the browser
        page.addEventListener("click", (e) => {
          const a = e.target.closest("a");
          if (!a) return;
          e.preventDefault();
          e.stopPropagation();
          const h = a.getAttribute("href");
          if (h) navigate(unwrap(h));
        });
        // Search boxes and other simple forms
        page.querySelectorAll("form").forEach((f) => (f.onsubmit = (e) => {
          e.preventDefault();
          if (f.dataset.method !== "get" || !f.dataset.action) { msg.textContent = "That form only works on the full site ↗"; return; }
          const u = new URL(f.dataset.action);
          f.querySelectorAll("input[name]").forEach((i) => u.searchParams.set(i.name, i.value));
          if (e.submitter?.name) u.searchParams.set(e.submitter.name, e.submitter.value || "");
          navigate(u.toString());
        }));
      };

      const fallbackCard = (url, host, meta, why) => {
        msg.textContent = `${host} opens in its own tab`;
        view.innerHTML = `<div class="br-card">
          ${meta?.image ? `<img src="${esc(meta.image)}" alt="">` : `<div class="br-site">🌐</div>`}
          ${meta?.source ? `<span class="src-tag" style="background:#5b2a86">${esc(meta.source)}</span>` : ""}
          <h3>${esc(meta?.title || host)}</h3>
          <p class="small muted">${why ? esc(why) + " " : ""}${esc(host)} has to open in a new tab.</p>
          <a class="btn primary" href="${esc(url)}" target="_blank" rel="noopener">Open ${esc(host)} ↗</a>
          <p class="small"><a href="#" data-try>Try loading it here anyway</a></p></div>`;
        view.querySelector("[data-try]").onclick = (e) => {
          e.preventDefault();
          view.innerHTML = `<iframe src="${esc(url)}"></iframe>`;
          msg.textContent = "If this stays blank, the site is blocking it — use ↗";
        };
      };

      const navigate = (url, meta = {}) => {
        let u = (url || "").trim();
        if (isYouTubeHome(/^https?:/i.test(u) ? u : "https://" + u)) { import("./youtube.js").then((m) => m.openYouTube()); return; }
        // Not a web address? Search for it.
        if (u && !/^https?:\/\//i.test(u) && !u.startsWith("/") && !u.startsWith("home.html") && (/\s/.test(u) || !/^[^\s/]+\.[a-z]{2,}(\/|$|\?|:)/i.test(u))) u = SEARCH(u);
        if (u && !/^https?:\/\//i.test(u) && !u.startsWith("/") && !u.startsWith("home.html")) u = "https://" + u;
        // Easter egg: Wikipedia's front page opens to the article about the online service that started it all
        try { const w = new URL(u); if (/^(www\.|en\.)?(m\.)?wikipedia\.org$/i.test(w.hostname) && /^\/?(wiki\/Main_Page)?$/i.test(w.pathname)) u = "https://en.wikipedia.org/wiki/AOL"; } catch {}
        hist.splice(pos + 1);
        hist.push({ url: u, meta });
        pos = hist.length - 1;
        render(hist[pos]);
      };
      win.navigate = navigate;

      body.querySelector(".br-form").onsubmit = (e) => { e.preventDefault(); navigate(urlBox.value); urlBox.blur(); };
      body.querySelector("[data-b=back]").onclick = () => { if (pos > 0) render(hist[--pos]); };
      body.querySelector("[data-b=fwd]").onclick = () => { if (pos < hist.length - 1) render(hist[++pos]); };
      body.querySelector("[data-b=reload]").onclick = () => pos >= 0 && render(hist[pos]);
      body.querySelector("[data-b=home]").onclick = () => navigate("");
      body.querySelector("[data-b=out]").onclick = () => { const cur = hist[pos]?.url; if (cur) window.open(cur, "_blank", "noopener"); };
      body.querySelector("[data-b=fav]").onclick = () => {
        const cur = hist[pos]?.url;
        if (cur) { addFavorite(cur, hist[pos].meta?.title || cur.replace(/^https?:\/\/(www\.)?/, "").slice(0, 40)); msg.textContent = "Added to Favorite Places ❤️"; }
      };
      navigate(url, meta);
    },
  });
  count++;
}

// Any link marked data-browse opens in the DialedUp Browser instead of a new tab.
document.addEventListener("click", (e) => {
  // Links to videos, songs, streams and posts play inside DialedUp
  const any = e.target.closest("a[href]");
  if (any && !e.metaKey && !e.ctrlKey && !any.hasAttribute("download") && /^https?:/i.test(any.getAttribute("href") || "") && embedFor(any.href)
      && !/wikipedia\.org/i.test(any.href)) {
    e.preventDefault();
    if (/youtube-nocookie/.test(embedFor(any.href))) import("./youtube.js").then((m) => m.openYouTube(any.href));
    else openBrowser(any.href, { title: any.textContent.trim().slice(0, 60) });
    return;
  }
  const a = e.target.closest("a[data-browse]");
  if (!a || e.metaKey || e.ctrlKey) return;
  e.preventDefault();
  openBrowser(a.href, { title: a.dataset.title, source: a.dataset.source, image: a.dataset.image });
});
