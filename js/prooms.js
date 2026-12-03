// Private chat rooms: invite-only. You get in with the room's invite link (sent by IM or email),
// then the room's ⚡moderator has to let you in. The database rules enforce all of this.
import { auth, db, ref, get, set, push, remove, update, onValue, off, query, orderByKey, limitToLast, serverTimestamp } from "./firebase.js";
import { openWindow, closeWindow, getWindow, setTitle, esc, contextMenu, focus } from "./wm.js";
import { me, userName, buddyList, openIM, openInfo, iconHTML } from "./chat.js";
import * as sfx from "./sounds.js";

const uid = () => auth.currentUser?.uid;
const SITE = "https://dialedup.lol/";
const newCode = () => [...crypto.getRandomValues(new Uint8Array(15))].map((b) => "abcdefghijkmnpqrstuvwxyz23456789"[b % 32]).join("");
export const inviteLink = (rid, code) => `${SITE}?proom=${encodeURIComponent(rid)}&k=${encodeURIComponent(code)}`;
const pendingKey = () => "du.prPending." + uid();

// ---------- Create ----------
export async function createPrivateRoom(name) {
  name = String(name || "").trim().slice(0, 60);
  if (!name) return null;
  const rid = push(ref(db, "prooms")).key;
  const code = newCode();
  await set(ref(db, `prooms/${rid}/info`), { name, owner: uid(), ownerName: me().screenName, created: Date.now() });
  await set(ref(db, `prooms/${rid}/members/${uid()}`), { n: me().screenName, at: Date.now() });
  await set(ref(db, `prooms/${rid}/code`), code);
  await set(ref(db, `myprooms/${uid()}/${rid}`), { name, mod: true });
  return rid;
}

// ---------- My private rooms (shown in People Plaza) ----------
export function mountMyRooms(el) {
  const r = ref(db, `myprooms/${uid()}`);
  onValue(r, (s) => {
    const rooms = Object.entries(s.val() || {});
    el.innerHTML = `${rooms.length ? `<ul class="list">${rooms.map(([rid, v]) => `<li class="row"><a href="#" data-pr="${esc(rid)}">🔒 ${esc(v.name)}</a><span class="small muted">${v.mod ? "⚡ you're the mod" : ""}</span></li>`).join("")}</ul>`
      : `<p class="small muted">You're not in any private rooms yet.</p>`}
      <form class="row" id="pr-new" style="gap:4px;margin-top:6px"><input id="pr-name" placeholder="New private room name" maxlength="60" style="flex:1"><button class="btn primary small-btn">🔒 Create</button></form>
      <p class="small muted" style="margin:4px 0 0">Private rooms are invite-only: you send the link by IM or email, and you approve everyone who asks to come in.</p>`;
    el.querySelectorAll("[data-pr]").forEach((a) => (a.onclick = (e) => { e.preventDefault(); openPrivateRoom(a.dataset.pr); }));
    el.querySelector("#pr-new").onsubmit = async (e) => {
      e.preventDefault();
      const n = el.querySelector("#pr-name").value.trim();
      if (!n) return;
      try { const rid = await createPrivateRoom(n); if (rid) { openPrivateRoom(rid); openInvite(rid); } }
      catch { alert("Couldn't create the room. The latest database rules may need to be published."); }
    };
  }, () => { el.innerHTML = `<p class="small muted">Private rooms need the latest database rules published.</p>`; });
  return r;
}

// ---------- Invite (link by IM, email, or copy) ----------
export async function openInvite(rid) {
  const [info, code] = await Promise.all([get(ref(db, `prooms/${rid}/info`)).then((s) => s.val()), get(ref(db, `prooms/${rid}/code`)).then((s) => s.val()).catch(() => null)]);
  if (!info || !code) { alert("Only members of this room can invite people."); return; }
  const link = inviteLink(rid, code);
  const pitch = `${me().screenName} invited you to the private chat room "${info.name}" on DialedUp. Tap to ask to join: ${link}`;
  const homies = buddyList();
  openWindow("prinvite." + rid, {
    title: `Invite to ${info.name}`, icon: "✉️", width: 340, height: 470,
    render(body) {
      body.innerHTML = `<p class="small" style="margin-top:0">Only people with this link can ask to join, and ${info.owner === uid() ? "you approve" : `⚡${esc(info.ownerName || "the moderator")} approves`} each one before they get in.</p>
        <label>Invite link <span class="row" style="gap:4px"><input class="pr-link" value="${esc(link)}" readonly style="flex:1;font-size:12px"><button type="button" class="btn small-btn" data-x="copy">Copy</button></span></label>
        <div class="row" style="gap:4px;justify-content:flex-start;flex-wrap:wrap;margin:6px 0">
          <a class="btn small-btn" data-x="email" href="mailto:?subject=${encodeURIComponent(`Join my private room "${info.name}" on DialedUp`)}&body=${encodeURIComponent(pitch)}">📧 Invite by Email</a>
          ${navigator.share ? `<button type="button" class="btn small-btn" data-x="share">📤 Text / Share…</button>` : ""}
        </div>
        <div class="panel"><h3>💬 Invite homies by IM</h3>
          ${homies.length ? `<ul class="list" style="max-height:150px;overflow:auto">${homies.map((b) => `<li><label class="check"><input type="checkbox" value="${esc(b)}"> ${esc(userName(b))}</label></li>`).join("")}</ul>
          <div class="row"><span></span><button class="btn primary small-btn" data-x="im">Send IM Invites</button></div>` : `<p class="small muted">Add homies to invite them by IM.</p>`}</div>
        ${info.owner === uid() ? `<p class="small"><a href="#" data-x="reset">🔄 Make a new link</a> <span class="muted">(the old link stops working)</span></p>` : ""}`;
      const box = body.querySelector(".pr-link");
      body.querySelector("[data-x=copy]").onclick = async () => { try { await navigator.clipboard.writeText(link); } catch { box.select(); document.execCommand("copy"); } body.querySelector("[data-x=copy]").textContent = "Copied!"; };
      body.querySelector("[data-x=share]")?.addEventListener("click", () => navigator.share({ title: `Join "${info.name}" on DialedUp`, text: pitch.replace(link, "").trim(), url: link }).catch(() => {}));
      body.querySelector("[data-x=im]")?.addEventListener("click", async () => {
        const picked = [...body.querySelectorAll("input[type=checkbox]:checked")].map((c) => c.value);
        if (!picked.length) return;
        const { sendTextIM } = await import("./chat.js");
        let ok = 0;
        for (const b of picked) { try { await sendTextIM(b, `🔒 ${pitch}`); ok++; } catch {} }
        alert(ok ? `✉️ Invite sent to ${ok} homie${ok === 1 ? "" : "s"} by IM.` : "Couldn't send the invites right now.");
        if (ok) closeWindow("prinvite." + rid);
      });
      body.querySelector("[data-x=reset]")?.addEventListener("click", async (e) => {
        e.preventDefault();
        if (!confirm("Make a new invite link? Anyone with the old link won't be able to ask to join anymore.")) return;
        try { await set(ref(db, `prooms/${rid}/code`), newCode()); closeWindow("prinvite." + rid); openInvite(rid); } catch { alert("Couldn't make a new link."); }
      });
    },
  });
}

// ---------- Opening an invite link ----------
/** Call on page load: remembers a ?proom= link until you're signed on. */
export function catchLinkFromURL() {
  const q = new URLSearchParams(location.search);
  const rid = q.get("proom"), k = q.get("k");
  if (!rid || !k) return;
  try { sessionStorage.setItem("du.proomLink", JSON.stringify({ rid, k })); } catch {}
  q.delete("proom"); q.delete("k");
  history.replaceState(null, "", location.pathname + (q.toString() ? "?" + q : "") + location.hash);
}
/** After sign-on: act on a remembered link, and check on rooms you asked to join earlier. */
export async function afterSignOn() {
  let link = null;
  try { link = JSON.parse(sessionStorage.getItem("du.proomLink") || "null"); sessionStorage.removeItem("du.proomLink"); } catch {}
  // after the sign-on windows (Welcome, feed…) have popped up, so the invitation lands on top
  if (link) setTimeout(() => askToJoin(link.rid, link.k).then(() => [2500, 6000].forEach((t) => setTimeout(() => focus("prjoin." + link.rid), t))), 3000);
  checkPending();
  watchMyRequests();
}

async function askToJoin(rid, code) {
  if (!/^[-_A-Za-z0-9]{12,30}$/.test(rid)) return;
  const me_ = uid();
  const info = (await get(ref(db, `prooms/${rid}/info`)).catch(() => null))?.val();
  if (!info) { alert("That private room doesn't exist anymore."); return; }
  const isMember = (await get(ref(db, `prooms/${rid}/members/${me_}`)).catch(() => null))?.val();
  if (isMember) { set(ref(db, `myprooms/${me_}/${rid}`), { name: info.name, ...(info.owner === me_ ? { mod: true } : {}) }).catch(() => {}); openPrivateRoom(rid); return; }
  let waitRef = null;
  openWindow("prjoin." + rid, {
    title: "Private Room Invitation", icon: "🔒", width: 320, height: 280,
    onClose: () => waitRef && off(waitRef),
    render(body) {
      body.innerHTML = `<div style="text-align:center"><div style="font-size:40px">🔒</div><h3 style="margin:4px 0">${esc(info.name)}</h3>
        <p class="small">A private room on DialedUp. ⚡<b>${esc(info.ownerName || "The moderator")}</b> lets people in.</p>
        <p class="pr-status small muted"></p>
        <button class="btn primary" data-x="ask">🙋 Ask to Join</button></div>`;
      const status = body.querySelector(".pr-status"), btn = body.querySelector("[data-x=ask]");
      btn.onclick = async () => {
        btn.disabled = true;
        try {
          await set(ref(db, `prooms/${rid}/requests/${me_}`), { code, n: me().screenName, ts: Date.now() });
          import("./notifs.js").then((m) => m.notify(info.owner, "roomreq", { room: info.name }));
          addPending(rid, info.name);
          waiting();
        } catch { btn.disabled = false; status.textContent = "That invite link doesn't work anymore. Ask for a new one."; }
      };
      const waiting = () => {
        btn.hidden = true;
        status.innerHTML = `⏳ Asked! Waiting for ⚡${esc(info.ownerName || "the moderator")} to let you in. You can close this; we'll tell you when you're in.`;
      };
      // already asked earlier?
      get(ref(db, `prooms/${rid}/requests/${me_}`)).then((s) => s.val() && waiting()).catch(() => {});
      waitRef = ref(db, `prooms/${rid}/members/${me_}`);
      onValue(waitRef, (s) => { if (s.val()) { closeWindow("prjoin." + rid); joined(rid, info.name); } }, () => {});
    },
  });
}

// Rooms you asked to join: remembered on this device, checked at sign-on and while you're on
const pending = () => { try { return JSON.parse(localStorage.getItem(pendingKey()) || "{}"); } catch { return {}; } };
function addPending(rid, name) { const p = pending(); p[rid] = name; localStorage.setItem(pendingKey(), JSON.stringify(p)); watchMyRequests(); }
function dropPending(rid) { const p = pending(); delete p[rid]; localStorage.setItem(pendingKey(), JSON.stringify(p)); }
function joined(rid, name) {
  dropPending(rid);
  set(ref(db, `myprooms/${uid()}/${rid}`), { name }).catch(() => {});
  sfx.alertBlip?.();
  openPrivateRoom(rid);
}
const reqWatch = new Map();
function watchMyRequests() {
  for (const [rid, name] of Object.entries(pending())) {
    if (reqWatch.has(rid)) continue;
    const r = ref(db, `prooms/${rid}/members/${uid()}`);
    reqWatch.set(rid, r);
    onValue(r, (s) => { if (s.val()) { off(r); reqWatch.delete(rid); if (!getWindow("prjoin." + rid)) { alert(`🔓 You're in! You were let into the private room "${name}".`); joined(rid, name); } } }, () => {});
  }
}
async function checkPending() {
  for (const [rid] of Object.entries(pending())) {
    const info = (await get(ref(db, `prooms/${rid}/info`)).catch(() => null))?.val();
    if (!info) { dropPending(rid); continue; }
    const asked = (await get(ref(db, `prooms/${rid}/requests/${uid()}`)).catch(() => null))?.val();
    const inRoom = (await get(ref(db, `prooms/${rid}/members/${uid()}`)).catch(() => null))?.val();
    if (!asked && !inRoom) dropPending(rid);   // the moderator said no
  }
}

// Moderators: someone asked to join one of your rooms
const modWatch = new Map();
export function watchRoomRequests() {
  const r = ref(db, `myprooms/${uid()}`);
  onValue(r, (s) => {
    for (const [rid, v] of Object.entries(s.val() || {})) {
      if (!v.mod || modWatch.has(rid)) continue;
      const rq = ref(db, `prooms/${rid}/requests`);
      modWatch.set(rid, rq);
      onValue(rq, (x) => {
        for (const [who, req] of Object.entries(x.val() || {})) {
          if (getWindow(`prreq.${rid}.${who}`) || getWindow("proom." + rid)) continue;
          openWindow(`prreq.${rid}.${who}`, {
            title: "Wants to Join", icon: "🙋", width: 300, height: 220,
            render(body) {
              body.innerHTML = `<p><b>${esc(req.n || userName(who))}</b> is asking to join your private room <b>🔒 ${esc(v.name)}</b>.</p>
                <div class="row"><button class="btn" data-x="no">Decline</button><button class="btn" data-x="info">🪪 Info</button><button class="btn primary" data-x="yes">✅ Let In</button></div>`;
              body.querySelector("[data-x=info]").onclick = () => openInfo(who);
              body.querySelector("[data-x=yes]").onclick = async () => { await approve(rid, who, req.n); closeWindow(`prreq.${rid}.${who}`); };
              body.querySelector("[data-x=no]").onclick = async () => { await decline(rid, who); closeWindow(`prreq.${rid}.${who}`); };
            },
          });
          sfx.alertBlip?.();
        }
      }, () => {});
    }
  }, () => {});
}
async function approve(rid, who, n) {
  try {
    await set(ref(db, `prooms/${rid}/members/${who}`), { n: String(n || userName(who)).slice(0, 20), at: Date.now() });
    await remove(ref(db, `prooms/${rid}/requests/${who}`));
    push(ref(db, `prooms/${rid}/messages`), { from: uid(), name: me().screenName, text: `⚡ ${me().screenName} let ${String(n || userName(who)).slice(0, 20)} into the room.`, type: "enter", ts: Date.now() }).catch(() => {});
  } catch { alert("Couldn't let them in. The latest database rules may need to be published."); }
}
const decline = (rid, who) => remove(ref(db, `prooms/${rid}/requests/${who}`)).catch(() => {});

// ---------- The private room window ----------
export async function openPrivateRoom(rid) {
  const id = "proom." + rid;
  if (getWindow(id)) return openWindow(id, {});
  const me_ = uid();
  const info = (await get(ref(db, `prooms/${rid}/info`)).catch(() => null))?.val();
  if (!info) { remove(ref(db, `myprooms/${me_}/${rid}`)).catch(() => {}); alert("That private room doesn't exist anymore."); return; }
  const member = (await get(ref(db, `prooms/${rid}/members/${me_}`)).catch(() => null))?.val();
  if (!member) { remove(ref(db, `myprooms/${me_}/${rid}`)).catch(() => {}); alert(`You're not in "${info.name}" anymore.`); return; }
  const isMod = info.owner === me_;
  const refs = [];
  let beat = null;
  const say = (text, type) => push(ref(db, `prooms/${rid}/messages`), { from: me_, name: me().screenName, text, ...(type ? { type } : {}), ts: Date.now() });
  openWindow(id, {
    title: `🔒 ${info.name}`, icon: "🔒", width: 410, height: 470,
    onClose: () => { refs.forEach((r) => off(r)); clearInterval(beat); remove(ref(db, `prooms/${rid}/here/${me_}`)).catch(() => {}); },
    render(body) {
      body.innerHTML = `<div class="room">
        <div class="room-main">
          <div class="small room-topic"><b>🔒 Private</b> · <span id="pr-topic">Invite-only room</span>${isMod ? ` <a href="#" data-x="topic" class="small">change</a>` : ""}</div>
          <div class="pr-requests" hidden></div>
          <div class="transcript"></div>
          <div class="compose"><textarea placeholder="Say something to the room…"></textarea><button class="btn primary">Send</button></div>
        </div>
        <aside class="room-people">
          <div class="small"><b id="pr-count">0</b> here now</div>
          <ul class="list" id="pr-people"></ul>
          <button class="btn small-btn" data-x="invite">✉️ Invite</button>
          ${isMod ? `<button class="btn small-btn danger" data-x="delete">🗑 Delete Room</button>` : `<button class="btn small-btn" data-x="leave">🚪 Leave Room</button>`}
        </aside></div>`;
      const tx = body.querySelector(".transcript"), ta = body.querySelector("textarea");
      const hereRef = ref(db, `prooms/${rid}/here/${me_}`);
      const touch = () => set(hereRef, Date.now()).catch(() => {});
      touch(); beat = setInterval(touch, 45000);

      const q = query(ref(db, `prooms/${rid}/messages`), orderByKey(), limitToLast(100));
      let first = true;
      onValue(q, (snap) => {
        const rows = [];
        snap.forEach((c) => {
          const m = c.val() || {};
          rows.push(m.type ? `<div class="msg small muted"><i>${esc(m.text)}</i></div>`
            : `<div class="msg"><span class="who ${m.from === me_ ? "me" : "them"}">${m.from === info.owner ? "⚡" : ""}${esc(m.name || "…")}</span>: ${esc(m.text)}</div>`);
        });
        tx.innerHTML = rows.join("") || `<p class="small muted" style="text-align:center">🔒 This room is private. Only people the moderator lets in can see it.</p>`;
        tx.scrollTop = tx.scrollHeight;
        if (!first) sfx.imIn();
        first = false;
      }, () => { closeWindow(id); alert(`You're not in "${info.name}" anymore.`); remove(ref(db, `myprooms/${me_}/${rid}`)).catch(() => {}); });
      refs.push(q);

      const topicRef = ref(db, `prooms/${rid}/topic`);
      onValue(topicRef, (s) => (body.querySelector("#pr-topic").textContent = s.val() || "Invite-only room"), () => {});
      refs.push(topicRef);
      body.querySelector("[data-x=topic]")?.addEventListener("click", (e) => {
        e.preventDefault();
        const t = prompt("Room topic:");
        if (t != null) set(topicRef, t.slice(0, 120)).catch(() => {});
      });

      // Members + who's here right now
      let members = {}, here = {};
      const paintPeople = () => {
        const online = (u) => Date.now() - (here[u] || 0) < 120000;
        const list = Object.keys(members).sort((a, b) => (online(b) - online(a)) || String(members[a].n).localeCompare(String(members[b].n)));
        body.querySelector("#pr-count").textContent = list.filter(online).length;
        body.querySelector("#pr-people").innerHTML = list.map((u) => `<li><a href="#" data-p="${esc(u)}" class="${online(u) ? "" : "muted"}">${u === info.owner ? `<span class="mod-bolt" title="Moderator">⚡</span>` : ""}${esc(members[u].n || userName(u))}${online(u) ? "" : " <span class=\"small\">(away)</span>"}</a></li>`).join("");
        body.querySelectorAll("[data-p]").forEach((a) => (a.onclick = (e) => { e.preventDefault(); personMenu(a.dataset.p, e.clientX, e.clientY); }));
      };
      const memRef = ref(db, `prooms/${rid}/members`), hRef = ref(db, `prooms/${rid}/here`);
      onValue(memRef, (s) => {
        members = s.val() || {};
        if (!members[me_]) { closeWindow(id); alert(`You're no longer in "${info.name}".`); remove(ref(db, `myprooms/${me_}/${rid}`)).catch(() => {}); return; }
        paintPeople();
      }, () => {});
      onValue(hRef, (s) => { here = s.val() || {}; paintPeople(); }, () => {});
      refs.push(memRef, hRef);
      const personMenu = (p, x, y) => {
        if (p === me_) return openInfo(p);
        contextMenu(x, y, [
          ...(isMod ? [{ label: "🚫 Remove from room", danger: true, action: async () => {
            if (!confirm(`Remove ${members[p]?.n || userName(p)} from this private room? They'd need a new invite and your OK to come back.`)) return;
            await remove(ref(db, `prooms/${rid}/members/${p}`)).catch(() => alert("Couldn't remove them."));
            say(`${members[p]?.n || "Someone"} was removed from the room by ⚡${me().screenName}.`, "leave").catch(() => {});
          } }, "-"] : []),
          { label: "💬 Send Instant Message", action: () => openIM(p) },
          { label: "🪪 Get Info", action: () => openInfo(p) },
        ]);
      };

      // Moderator: requests to join, right in the room
      if (isMod) {
        const rq = ref(db, `prooms/${rid}/requests`);
        onValue(rq, (s) => {
          const reqs = Object.entries(s.val() || {});
          const box = body.querySelector(".pr-requests");
          box.hidden = !reqs.length;
          box.innerHTML = reqs.map(([who, r]) => `<div class="pr-req">🙋 <b>${esc(r.n || userName(who))}</b> wants to join
            <button class="btn small-btn primary" data-ok="${esc(who)}">✅ Let In</button><button class="btn small-btn" data-no="${esc(who)}">Decline</button></div>`).join("");
          box.querySelectorAll("[data-ok]").forEach((b) => (b.onclick = () => { const w = b.dataset.ok; approve(rid, w, (s.val() || {})[w]?.n); closeWindow(`prreq.${rid}.${w}`); }));
          box.querySelectorAll("[data-no]").forEach((b) => (b.onclick = () => { decline(rid, b.dataset.no); closeWindow(`prreq.${rid}.${b.dataset.no}`); }));
          if (reqs.length) sfx.alertBlip?.();
        }, () => {});
        refs.push(rq);
      }

      body.querySelector("[data-x=invite]").onclick = () => openInvite(rid);
      body.querySelector("[data-x=leave]")?.addEventListener("click", async () => {
        if (!confirm(`Leave "${info.name}"? You'd need a new invite and the moderator's OK to come back.`)) return;
        await say(`${me().screenName} left the room.`, "leave").catch(() => {});
        await remove(ref(db, `prooms/${rid}/members/${me_}`)).catch(() => {});
        remove(ref(db, `myprooms/${me_}/${rid}`)).catch(() => {});
        closeWindow(id);
      });
      body.querySelector("[data-x=delete]")?.addEventListener("click", async () => {
        if (!confirm(`Delete "${info.name}" for everyone? All its messages are erased. This can't be undone.`)) return;
        try { await remove(ref(db, `prooms/${rid}`)); remove(ref(db, `myprooms/${me_}/${rid}`)).catch(() => {}); closeWindow(id); }
        catch { alert("Couldn't delete the room."); }
      });
      const send = () => {
        const t = ta.value.trim();
        if (!t) return;
        ta.value = "";
        say(t.slice(0, 1000)).catch(() => alert("Couldn't send. You may not be in this room anymore."));
      };
      body.querySelector(".compose .btn").onclick = send;
      ta.onkeydown = (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } };
    },
  });
}

// Invite links clicked inside DialedUp (in IMs, mail) open here instead of a new tab
document.addEventListener("click", (e) => {
  const a = e.target.closest?.("a[href]");
  if (!a || !uid()) return;
  let u;
  try { u = new URL(a.href); } catch { return; }
  if (!/^(www\.)?dialedup\.lol$|^dialed-up\.github\.io$/.test(u.hostname) && u.origin !== location.origin) return;
  const rid = u.searchParams.get("proom"), k = u.searchParams.get("k");
  if (!rid || !k) return;
  e.preventDefault();
  e.stopPropagation();
  askToJoin(rid, k);
}, true);
