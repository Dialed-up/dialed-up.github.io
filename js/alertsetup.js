// "Get alerts on your phone": a step-by-step guide that keeps coming back (gently) until alerts are on.
// On iPhone, alerts only work in the Home Screen app, so step 1 is adding DialedUp to the Home Screen.
import { auth } from "./firebase.js";
import { openWindow, closeWindow, getWindow } from "./wm.js";
import { notifyOn, enableNotifications } from "./notify.js";

const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const inApp = () => window.matchMedia?.("(display-mode: standalone)").matches || navigator.standalone === true;
const canAlert = () => "Notification" in window && "serviceWorker" in navigator;
const snoozeKey = () => "du.alertSnooze." + (auth.currentUser?.uid || "");

export const alertsDone = () => notifyOn();
const snoozed = () => Number(localStorage.getItem(snoozeKey()) || 0) > Date.now();
export function snoozeAlerts(hours = 20) { try { localStorage.setItem(snoozeKey(), String(Date.now() + hours * 3600000)); } catch {} }

/** Which step this device is on. */
function step() {
  if (alertsDone()) return "done";
  if (isIOS() && !inApp()) return /crios|fxios|edgios/i.test(navigator.userAgent) ? "safari" : "install";
  if (!canAlert()) return "unsupported";
  if (Notification.permission === "denied") return "denied";
  return "turnon";
}

/** On sign-on: show the guide if alerts aren't on yet (unless they tapped "Later" recently). */
export function maybeAskForAlerts() {
  if (step() === "done" || step() === "unsupported" || snoozed()) return;
  setTimeout(() => { if (!getWindow("alertsetup") && !alertsDone() && !document.querySelector(".win[data-id^=\"prjoin.\"]")) openAlertSetup(); }, 9000);
}

export function openAlertSetup() {
  openWindow("alertsetup", {
    title: "Get Alerts on Your Phone", icon: "🔔", width: 340, height: 470,
    render(body) { paint(body); },
  });
}

function paint(body) {
  const s = step();
  const later = `<button class="btn small-btn" data-x="later">Later</button>`;
  const head = (n, t) => `<div class="as-head">${n ? `<span class="as-step">Step ${n} of 2</span>` : ""}<h3>${t}</h3></div>`;
  const why = `<p class="small muted">So you know right away when a homie IMs you, sends mail, or likes your post, even when DialedUp is closed.</p>`;
  const html = {
    install: `${head(1, "📲 Add DialedUp to your Home Screen")}${why}
      <ol class="install-steps">
        <li>Tap the <b>Share</b> button <span class="share-ic">⬆︎</span> at the bottom of Safari. (Don't see it? Tap <b>···</b> first.)</li>
        <li>Scroll down and tap <b>Add to Home Screen</b> <span class="share-ic">➕</span></li>
        <li>Make sure <b>Open as Web App</b> is on, then tap <b>Add</b>.</li>
        <li>Close Safari and open <b>DialedUp</b> from the new icon on your Home Screen. Step 2 is waiting there. 👍</li>
      </ol>
      <p class="small muted">iPhone only allows alerts from Home Screen apps. It takes 20 seconds.</p>
      <div class="row">${later}<button class="btn primary small-btn" data-x="ok">Got it</button></div>
      <div class="install-arrow">⬇︎</div>`,
    safari: `${head(1, "🧭 Open DialedUp in Safari")}${why}
      <p>iPhone only lets <b>Safari</b> add apps to the Home Screen. Open Safari, go to <b>${location.host}</b>, and you'll get the next step there.</p>
      <div class="row">${later}<button class="btn primary small-btn" data-x="ok">Got it</button></div>`,
    turnon: `${head(isIOS() ? 2 : 0, isIOS() ? "🔔 Last step: turn on alerts" : "🔔 Turn on alerts")}${why}
      <p>Tap the button, then tap <b>Allow</b> when your ${isIOS() ? "iPhone" : "browser"} asks.</p>
      <p style="text-align:center"><button class="btn primary as-big" data-x="on">🔔 Turn On Alerts</button></p>
      <div class="row">${later}<span></span></div>`,
    denied: `${head(0, "🔕 Alerts are blocked")}
      <p>${isIOS() ? "Go to iPhone <b>Settings → Notifications → DialedUp</b> and turn on <b>Allow Notifications</b>." : "Click the 🔒 next to the web address, set <b>Notifications</b> to <b>Allow</b>, then reload DialedUp."}</p>
      <div class="row">${later}<button class="btn primary small-btn" data-x="ok">Got it</button></div>`,
    done: `${head(0, "✅ You're all set!")}<p>Alerts are on for this ${isIOS() ? "iPhone" : "device"}. Want to test it? <b>File → 🔔 Send Me a Test Alert</b>.</p>
      <div class="row"><span></span><button class="btn primary small-btn" data-x="close">Done</button></div>`,
    unsupported: `${head(0, "This browser can't do alerts")}<p>Try DialedUp in Safari (iPhone) or Chrome.</p><div class="row"><span></span><button class="btn primary small-btn" data-x="close">OK</button></div>`,
  }[s];
  body.innerHTML = `<div class="alert-setup">${html}</div>`;
  const on = (x, f) => body.querySelector(`[data-x=${x}]`)?.addEventListener("click", f);
  on("later", () => { snoozeAlerts(20); closeWindow("alertsetup"); });
  on("ok", () => { snoozeAlerts(6); closeWindow("alertsetup"); });
  on("close", () => closeWindow("alertsetup"));
  on("on", async () => { await enableNotifications(); paint(body); });
}
