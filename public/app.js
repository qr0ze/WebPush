'use strict';
// Front-end: register the service worker, subscribe to push, hand the
// subscription to the server. On iOS this only works when launched from the
// Home Screen (standalone) — Safari tabs cannot request push permission.
//
// iOS/WebKit gotcha that bit us: Notification.requestPermission() must be the
// FIRST call inside the tap handler, before any `await`. Awaiting the service
// worker first consumes the user-activation and iOS then denies the request
// WITHOUT showing a prompt (and the app never appears in Settings ›
// Notifications). So we register the SW at page load — not on the tap — and the
// tap handler calls requestPermission() synchronously up front.

const $ = (id) => document.getElementById(id);
const setStatus = (msg, cls) => { const s = $('status'); s.textContent = msg; s.className = cls || ''; };

// iOS: true only when opened from the installed Home Screen icon.
const isStandalone = window.matchMedia('(display-mode: standalone)').matches
  || window.navigator.standalone === true;

const pushSupported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

// Kick off SW registration now, at load (no gesture needed). The tap handler
// awaits this instead of calling register() itself, keeping the activation.
let swRegPromise = null;
if (pushSupported) {
  swRegPromise = navigator.serviceWorker.register('/sw.js');
  // Attach a handler now, even if Enable is never tapped.
  swRegPromise.catch(() => setStatus('Could not prepare notifications. Check the connection and reopen Push.', 'err'));
}

async function registerSubscription(sub, includeLabel = false) {
  const payload = typeof sub.toJSON === 'function' ? sub.toJSON() : { ...sub };
  const label = $('device-name').value.trim();
  if (includeLabel && label) payload.deviceLabel = label;
  const r = await fetch('/api/subscribe', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    cache: 'no-store', redirect: 'error',
  });
  if (!r.ok) throw new Error('server rejected subscription');
}

function urlB64ToUint8Array(base64) {
  const pad = '='.repeat((4 - (base64.length % 4)) % 4);
  const b64 = (base64 + pad).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(b64);
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

async function enable() {
  $('enable').disabled = true;
  try {
    // 1) Permission request FIRST — synchronous within the tap, before any await.
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') {
      setStatus(
        perm === 'denied'
          ? 'Blocked. Delete this app from the Home Screen, re-add it from Safari, reopen, and tap Enable again.'
          : 'No prompt shown. Make sure you opened this from the Home-Screen icon (not Safari), then tap Enable again.',
        'err');
      $('enable').disabled = false;
      return;
    }

    // 2) Now it's safe to await the service worker and subscribe.
    const reg = (await swRegPromise) || (await navigator.serviceWorker.register('/sw.js'));
    await navigator.serviceWorker.ready;

    const key = await (await fetch('/api/vapidPublicKey')).text();
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlB64ToUint8Array(key),
      });
    }
    await registerSubscription(sub, true);
    localStorage.setItem('pushDeviceName', $('device-name').value.trim());

    markEnabled();
    loadLog();
  } catch (e) {
    setStatus('Failed: ' + e.message, 'err');
    $('enable').disabled = false;
  }
}

// Subscribed state is shown on the toggle itself — no status line.
function markEnabled() {
  const b = $('enable');
  b.textContent = 'Enabled';
  b.disabled = true;
  $('device-setup').style.display = 'none';
}

// Clearing hides what is on screen from this device only. The server log is
// shared by every device, so only the dashboard credential can wipe it.
const CLEARED_KEY = 'pushHistoryClearedThrough';
let newestShown = null;
function clearHistory() {
  if (!newestShown || !confirm('Clear the history on this device? The dashboard keeps its copy.')) return;
  localStorage.setItem(CLEARED_KEY, newestShown);
  renderLog([]);
}

// --- Notification history --------------------------------------------------

function relTime(iso) {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)}d ago`;
  return new Date(iso).toLocaleDateString();
}

function showEmpty(text) {
  const d = document.createElement('div');
  d.className = 'empty';
  d.textContent = text;
  $('log').replaceChildren(d);
  $('logcount').textContent = '';
  newestShown = null;
  $('clear').disabled = true;
}

// Build entries with textContent (never innerHTML) — message bodies are
// arbitrary text from whatever script POSTed /send.
function renderLog(msgs) {
  const log = $('log');
  log.replaceChildren();
  $('logcount').textContent = msgs.length ? `${msgs.length}` : '';
  newestShown = msgs.length ? msgs[0].time : null; // newest first
  $('clear').disabled = !msgs.length;
  if (!msgs.length) return showEmpty('No notifications yet.');
  for (const m of msgs) {
    const card = document.createElement('div');
    card.className = 'msg';
    const head = document.createElement('div');
    head.className = 'head';
    const title = document.createElement('span');
    title.className = 'title';
    title.textContent = m.title || 'Notification';
    const time = document.createElement('span');
    time.className = 'time';
    time.dataset.iso = m.time; // lets a same-body poll re-age this span without a rebuild
    time.textContent = relTime(m.time);
    time.title = new Date(m.time).toLocaleString();
    head.append(title, time);
    if (m.silent || m.test) {
      const state = document.createElement('span');
      state.className = 'state';
      state.textContent = m.test ? 'Device test' : 'History only';
      head.appendChild(state);
    }
    card.appendChild(head);
    if (m.body) {
      const body = document.createElement('div');
      body.className = 'body';
      body.textContent = m.body;
      card.appendChild(body);
    }
    if (m.url && m.url !== '/') {
      const url = document.createElement('div');
      url.className = 'url';
      url.textContent = m.url;
      card.appendChild(url);
      card.classList.add('link');
      card.addEventListener('click', () => { window.open(m.url, '_blank'); });
    }
    log.appendChild(card);
  }
}

// Exact text of the last successful history body. Polls mostly return
// byte-identical history (one new entry per ~15 polls), and re-rendering for
// that would rebuild a hundred cards — listeners and all —
// for nothing.
let lastLogText = null;

async function deviceSubscription() {
  const reg = await swRegPromise;
  const sub = reg && await reg.pushManager.getSubscription();
  return sub ? sub.toJSON() : null;
}

async function loadLog() {
  try {
    const sub = await deviceSubscription();
    if (!sub) {
      lastLogText = null;
      showEmpty('Enable notifications here to see this device\u2019s history, or open the dashboard.');
      return;
    }
    const r = await fetch('/api/device/messages', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: sub.endpoint, auth: sub.keys.auth }),
      cache: 'no-store', redirect: 'error',
    });
    if (r.status === 401) {
      lastLogText = null;
      showEmpty('The server doesn\u2019t have this device enabled. Its history is in the dashboard.');
      return;
    }
    if (!r.ok) throw new Error(r.status);
    const text = await r.text();
    if (text === lastLogText) {
      // Same history: only the relative ages have moved on. Re-age just the
      // clock spans; every card element stays exactly where it is.
      for (const t of $('log').querySelectorAll('.time[data-iso]')) t.textContent = relTime(t.dataset.iso);
      return;
    }
    const cleared = localStorage.getItem(CLEARED_KEY) || '';
    const messages = JSON.parse(text).filter((m) => m.time > cleared);
    lastLogText = text;
    renderLog(messages);
  } catch {
    lastLogText = null; // a failed poll must not be papered over by a stale hit
    showEmpty('Could not load history.');
  }
}

function boot() {
  $('device-name').value = localStorage.getItem('pushDeviceName') || '';
  // Any browser with a subscription can show its history, so wire it up before
  // the early returns below. Refresh when the PWA returns to the foreground
  // (iOS freezes timers in background) and every 30s while visible.
  loadLog();
  document.addEventListener('visibilitychange', () => { if (!document.hidden) loadLog(); });
  setInterval(() => { if (!document.hidden) loadLog(); }, 30000);

  $('clear').addEventListener('click', clearHistory);

  if (!pushSupported) { setStatus('This browser has no Web Push (needs iOS 16.4+, Safari).', 'err'); $('enable').disabled = true; $('device-setup').style.display = 'none'; return; }
  if (!isStandalone) { $('enable').style.display = 'none'; $('device-setup').style.display = 'none'; $('install').style.display = 'block'; return; }
  // Reflect current permission/subscription state on open.
  if (Notification.permission === 'granted') {
    swRegPromise.then((reg) => reg && reg.pushManager.getSubscription()).then(async (sub) => {
      if (sub) { await registerSubscription(sub); markEnabled(); }
    }).catch(() => setStatus('This device could not confirm its registration. Check the connection and reopen Push.', 'warn'));
  } else if (Notification.permission === 'denied') {
    setStatus('Notifications are blocked for this app. Delete it from the Home Screen and re-add it to reset.', 'warn');
  }
  $('enable').addEventListener('click', enable);
}
boot();
