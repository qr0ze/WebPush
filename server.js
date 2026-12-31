'use strict';
// WebPush — self-hosted iOS Web Push (VAPID) server.
//
// Replaces ntfy: your scripts POST /send here, this server signs the message
// with your VAPID key and hands it to Apple's push endpoint (web.push.apple.com),
// which wakes the PWA's service worker on the iPhone. No ntfy, no Firebase, no
// OneSignal — but Apple's push transit is unavoidable on iOS (see README).
//
// TLS is terminated separately. The application binds plain HTTP on loopback
// only. Remote PWA/native access requires a separately reviewed HTTPS front
// door and deployment-specific authorization; none is provisioned by this repo.
//
// State lives in DATA_DIR (native ./data) so it survives restarts:
//   vapid.json         generated once; subscriptions are bound to this keypair
//   config.json        the send token (auth for /send)
//   subscriptions.json array of PushSubscription objects
//   messages.json      capped log of sent notifications (the in-app history)

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const webpush = require('web-push');
const { attachNative } = require('./native');
const { createDestinations, createDashboardAuthorizer, webPushPayload, attachDashboard, destinationId } = require('./destinations');
const { createForwarding, eventMetadata, describeEvent } = require('./forwarding');

const PORT = parseInt(process.env.PORT || '8093', 10);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const FQDN = process.env.FQDN || 'localhost';
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:admin@localhost';
const DELIVERY_MODE = process.env.WEBPUSH_DELIVERY_MODE || 'live';
const RELEASE_BUILD_ID = process.env.RELEASE_BUILD_ID || 'unmanaged';
const RELEASE_SOURCE_REVISION = process.env.RELEASE_SOURCE_REVISION || 'unmanaged';
const RELEASE_DIGEST = process.env.RELEASE_DIGEST || 'unmanaged';

if (DELIVERY_MODE !== 'live' && DELIVERY_MODE !== 'disabled') {
  console.error(`[init] FATAL: unsupported WEBPUSH_DELIVERY_MODE=${DELIVERY_MODE}`);
  process.exit(1);
}

const P = (f) => path.join(DATA_DIR, f);

// Missing file -> fallback (first run, expected). Present but unparseable is NOT
// the same thing: silently falling back there is how a truncated vapid.json
// turns into a brand-new keypair that unsubscribes every device, so it throws.
const readJSON = (f, fallback) => {
  let raw;
  let fd;
  try {
    fd = fs.openSync(P(f), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid()) throw new Error(`${f} is not an owned regular state file`);
    // Repair permissions on the inspected descriptor, never through a path
    // that could have been replaced with a symlink. Preserve all state bytes.
    fs.fchmodSync(fd, 0o600);
    raw = fs.readFileSync(fd, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw e;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  try {
    return JSON.parse(raw);
  } catch (e) {
    // JSON parser messages may quote credential bytes from a corrupt file.
    throw new Error(`${f} exists but is not valid JSON (refusing to overwrite it)`);
  }
};

// tmp + rename so an interrupted write can never leave a half-written file for
// the next boot to read as corrupt.
const writeJSON = (f, v) => {
  const dest = P(f);
  const tmp = `${dest}.tmp.${process.pid}`;
  let created = false;
  try {
    // Exclusive staging avoids following a stale symlink. Config is private
    // from its first byte, independently of umask and the previous file mode.
    const fd = fs.openSync(tmp, 'wx', 0o600);
    created = true;
    try {
      fs.writeFileSync(fd, JSON.stringify(v, null, 2));
      if (f === 'config.json') fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, dest);
  } catch (e) {
    if (created) { try { fs.unlinkSync(tmp); } catch {} }
    throw e;
  }
};

// --- VAPID keys: generate once, then reuse forever (subs die if these change) -
// A corrupt (not missing) vapid.json/config.json now aborts startup instead of
// being replaced: regenerating would unsubscribe every device and invalidate the
// send token held by every caller. Restore the file (or delete it deliberately,
// accepting a re-Enable on each device) rather than letting the server guess.
let vapid;
try {
  vapid = readJSON('vapid.json', null);
} catch (e) {
  console.error(`[init] FATAL: ${e.message}`);
  console.error('[init] restore data/vapid.json from a backup, or delete it to '
    + 'start fresh (every device must then re-Enable notifications).');
  process.exit(1);
}
if (!vapid || !vapid.publicKey || !vapid.privateKey) {
  vapid = webpush.generateVAPIDKeys();
  writeJSON('vapid.json', vapid);
  console.log('[init] generated new VAPID keypair -> data/vapid.json');
}
webpush.setVapidDetails(VAPID_SUBJECT, vapid.publicKey, vapid.privateKey);

// --- Send token: auth for /send. Use env if given, else generate + persist ----
let config;
try {
  config = readJSON('config.json', {});
} catch (e) {
  console.error(`[init] FATAL: ${e.message}`);
  console.error('[init] restore data/config.json, or delete it to mint a new '
    + 'send token (every caller must then be updated).');
  process.exit(1);
}
if (process.env.SEND_TOKEN) config.sendToken = process.env.SEND_TOKEN;
if (!config.sendToken) {
  config.sendToken = crypto.randomBytes(24).toString('base64url');
  console.log('[init] generated send token -> data/config.json');
}
if (!Object.hasOwn(config, 'dashboardToken')) {
  config.dashboardToken = crypto.randomBytes(32).toString('base64url');
  console.log('[init] generated independent dashboard credential -> data/config.json');
}
if (typeof config.dashboardToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(config.dashboardToken)
    || Buffer.from(config.dashboardToken, 'base64url').toString('base64url') !== config.dashboardToken
    || config.dashboardToken === config.sendToken) {
  console.error('[init] FATAL: invalid or non-independent dashboard credential');
  process.exit(1);
}
writeJSON('config.json', config);
const SEND_TOKEN = config.sendToken;
const DASHBOARD_TOKEN = config.dashboardToken;

// --- Subscriptions store -------------------------------------------------------
// Also fatal when corrupt: booting with an empty list would look healthy while
// every push silently reached nobody.
let subs;
try {
  subs = readJSON('subscriptions.json', []);
} catch (e) {
  console.error(`[init] FATAL: ${e.message}`);
  console.error('[init] restore data/subscriptions.json, or delete it and '
    + 're-Enable notifications on each device.');
  process.exit(1);
}
if (!Array.isArray(subs) || subs.some((s) => !s || typeof s.endpoint !== 'string' || !s.endpoint)) {
  console.error('[init] FATAL: subscriptions.json is not a subscription array');
  process.exit(1);
}
const replaceSubs = (next) => { writeJSON('subscriptions.json', next); subs = next; };
const subKey = (s) => (s && s.endpoint) || '';
let destinations;
try {
  destinations = createDestinations({ read: readJSON, write: writeJSON,
    getSubscriptions: () => subs, replaceSubscriptions: replaceSubs });
} catch (e) {
  console.error(`[init] FATAL: ${e.message}`);
  process.exit(1);
}

let forwarding;
try { forwarding = createForwarding({ read: readJSON, write: writeJSON }); }
catch (e) {
  console.error(`[init] FATAL: ${e.message}`);
  process.exit(1);
}

// --- The bounded notification envelope (wp-xqk) --------------------------------
// Every notification is fully decided HERE, before anything is sent or written.
//
//   1. Identity has to exist before fanout. The id used to be minted while the
//      history row was appended — i.e. AFTER the push had already left — so the
//      thing on the wire and the thing in the log had no shared name. A native
//      receiver (wp-9pt) cannot deduplicate or acknowledge what has no id, so
//      the id, the millisecond `t`, the ISO `time` and the `exp` are assigned
//      once and the wire payload and the history row are both derived from
//      that. The row is registered in arrival order before delivery, so a slow
//      send cannot land behind a later fast one.
//
//   2. Sensitivity is a property of the URL, not of what the caller says. The
//      old code stripped the one-time UAC approval token from history only when
//      the caller passed `category: "uac"`, so any caller that said
//      `category: "zellij"` persisted a live capability into a log any
//      reader of the origin can GET without a token. Detection below works on the
//      normalized, repeatedly percent-decoded path; the caller's category never
//      enters that decision.
//
//   3. Every bound is checked before the first byte is sent OR written. A
//      refusal (400) is deliberate: a silently truncated notification is a
//      partial result that looks healthy, which is the outcome this estate
//      treats as the dangerous one.
//
// This lives in server.js rather than its own module because it is the decision
// every route here shares. A second module CAN ship — native.js does — but only
// because it is named in all three allow-lists (.dockerignore, Dockerfile's
// COPY, release.py's build-context list) and `release.py check` fails when any
// of them stops naming it. A module added without that would build cleanly and
// then crash on require() inside LIVE.

// Bounds are counted in JS string length, except `frame`, which is the UTF-8
// byte length of the complete native/history envelope. Apple gets a separately
// bounded copy when that frame exceeds Web Push's encrypted payload allowance.
const LIMITS = Object.freeze({
  title: 200,
  body: 2000,
  category: 24,
  tag: 200,
  url: 2048,
  frame: 8192,
});

const TTL_DEFAULT = 3600; // unchanged from the pre-envelope server
const TTL_MIN = 1;
const TTL_MAX = 86400;

// 96 bits of randomness -> 16 base64url characters. Opaque: it encodes no time,
// no sender and no sequence, so publishing it in history leaks nothing.
const newId = () => crypto.randomBytes(12).toString('base64url');

// --- Categories ----------------------------------------------------------------
// Senders may pass an explicit `category` on /send; otherwise it is inferred
// from the title/body so existing senders (sub-hub) need no changes:
//   uac    — the Windows UAC watcher (titles start with "UAC")
//   usage  — sub-hub usage events (" · tokenreset/tokenboost/tokenwarn/…")
//   claude — Claude waiting on the human ("needs you", " · response/cacheexpiry")
//   other  — everything else (tests, one-off scripts)
function inferCategory(m) {
  const title = String((m && m.title) || '');
  const body = String((m && m.body) || '');
  if (/^\W*uac\b/i.test(title)) return 'uac';
  if (/[·-]\s*(token\w+|tierchange|credits|login)\b/i.test(title)) return 'usage';
  if (/needs you/i.test(title + ' ' + body) || /[·-]\s*(response|cacheexpiry)\b/i.test(title)) return 'claude';
  return 'other';
}

// --- URL safety ----------------------------------------------------------------
// The notification URL is opened by the service worker (`clients.openWindow`) on
// a phone, so it must be a same-origin path and nothing else. Everything below
// is a way a string that "looks relative" stops being same-origin in a browser:
//   //evil.example      protocol-relative — a different origin
//   /\evil.example      backslash; WHATWG treats \ as / in the authority
//   /\t/evil.example    control characters are stripped, then it is //evil…
//   http:/x             a scheme
// A parse against a throwaway base is the last check rather than the only one:
// the explicit refusals above give the caller a reason it can act on.
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const URL_BASE = 'https://webpush.invalid';

// Percent-decode repeatedly, because `/appro%76e` and `/%2fapprove` are the same
// page to a server that decodes once and to a human reading the tap target.
// Returns null when any layer is malformed, OR when the string is still changing
// after DECODE_MAX_LAYERS: a fixed number of decodes that stops mid-chain would
// leave the last (deepest) spelling unexamined, so the unresolved case fails
// closed instead of being reported as "not the approval page".
const DECODE_MAX_LAYERS = 8;
function decodeLayers(s) {
  const layers = [s];
  let cur = s;
  for (let i = 0; i < DECODE_MAX_LAYERS; i += 1) {
    let next;
    try { next = decodeURIComponent(cur); } catch { return null; }
    if (next === cur) return layers;
    layers.push(next);
    cur = next;
  }
  return null;
}

// Every spelling of the approval page. `/approve` is served by express's
// `extensions: ['html']` fallback, so `/approve` and `/approve.html` are one
// page and must be one decision here.
const APPROVE_PATHS = new Set(['/approve', '/approve.html', '/approve/index.html']);

// Fold one decoded layer into the single spelling APPROVE_PATHS is written in.
// Backslashes are separators to WHATWG, repeated separators collapse, dot
// segments resolve (`/x/%2e%2e/approve`), a trailing slash is not a new page,
// and NFKC folds the compatibility characters (fullwidth `ａ`, `℅`) that render
// as the same word. Anything left over is compared literally.
function foldPath(layer) {
  let p;
  try { p = layer.normalize('NFKC'); } catch { return null; }
  p = p.toLowerCase().replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  const out = [];
  for (const seg of p.split('/')) {
    if (seg === '.') continue;
    if (seg === '..') { if (out.length > 1) out.pop(); continue; }
    out.push(seg);
  }
  p = out.join('/');
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return p;
}

// true / false / null (undecidable -> caller fails closed).
function pathIsApprove(pathname) {
  const layers = decodeLayers(pathname);
  if (layers === null) return null;
  for (const layer of layers) {
    // A control character that only appears once decoded (`/appro%09ve`,
    // `/%0aapprove`) is exactly the shape whose meaning differs between the
    // URL parser, the static handler and a human: undecidable, not harmless.
    if (CONTROL_CHARS.test(layer)) return null;
    const p = foldPath(layer);
    if (p === null) return null;
    if (APPROVE_PATHS.has(p)) return true;
  }
  return false;
}

// { url, parsed, sensitive } or { error }.
function classifyUrl(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return { url: '/', parsed: new URL('/', URL_BASE), sensitive: false };
  }
  if (typeof raw !== 'string') return { error: 'url must be a string' };
  if (Buffer.from(raw, 'utf8').toString('utf8') !== raw) return { error: 'url contains invalid Unicode' };
  if (raw.length > LIMITS.url) return { error: `url exceeds ${LIMITS.url} characters` };
  if (CONTROL_CHARS.test(raw)) return { error: 'url contains control characters' };
  if (raw.includes('\\')) return { error: 'url contains a backslash' };
  if (raw[0] !== '/') return { error: 'url must be a same-origin path starting with /' };
  if (raw[1] === '/') return { error: 'url must not be protocol-relative' };
  let parsed;
  try { parsed = new URL(raw, URL_BASE); } catch { return { error: 'url is not parseable' }; }
  if (parsed.origin !== URL_BASE) return { error: 'url is not same-origin' };
  const sensitive = pathIsApprove(parsed.pathname);
  if (sensitive === null
    || decodeLayers(parsed.search) === null
    || decodeLayers(parsed.hash) === null) {
    return { error: 'url contains malformed percent-encoding' };
  }
  return { url: raw, parsed, sensitive };
}

// --- Approval capability -------------------------------------------------------
// The only capability form this server ever mints is exactly `?id=..&t=..` with
// no fragment (see /api/uac/arm). Anything else on the approval page — a
// fragment, a third parameter, a repeated one, a value outside base64url — is
// an unrecognized form and is refused rather than interpreted.
const CAP_VALUE = /^[A-Za-z0-9_-]{1,64}$/;

// { present:false } | { present:true, form:null } | { present:true, form:{id,t} }
function readCapability(parsed) {
  if (parsed.search === '' && parsed.hash === '') return { present: false };
  if (parsed.hash !== '') return { present: true, form: null };
  const params = [...new URLSearchParams(parsed.search)];
  if (params.length !== 2) return { present: true, form: null };
  const map = new Map(params);
  if (map.size !== 2 || !map.has('id') || !map.has('t')) return { present: true, form: null };
  const id = map.get('id');
  const t = map.get('t');
  if (!CAP_VALUE.test(id) || !CAP_VALUE.test(t)) return { present: true, form: null };
  return { present: true, form: { id, t } };
}

// --- The envelope --------------------------------------------------------------

function boundedString(value, name, max, fallback) {
  if (value === undefined || value === null) return { value: fallback };
  if (typeof value !== 'string') return { error: `${name} must be a string` };
  if (Buffer.from(value, 'utf8').toString('utf8') !== value) return { error: `${name} contains invalid Unicode` };
  if (value.length > max) return { error: `${name} exceeds ${max} characters` };
  return { value };
}

/**
 * Build the single envelope behind one notification.
 *
 * @param {object} input  the caller's JSON body ({title, body, url, tag,
 *                        category, silent, ttl})
 * @returns {{error:string}} to refuse with 400, or
 *   {envelope, wire, frame, ttl, history}
 */
const CHANNELS = ['webpush', 'native'];
const wantsChannel = (row, channel) => !Array.isArray(row.channels) || row.channels.includes(channel);

function buildEnvelope(input) {
  // A JSON body that is not an object (a bare string/number/array) used to be
  // read field-by-field, every field came back undefined, and the server
  // manufactured a normal "Notification" from a request it had not understood.
  // That is a partial result wearing a healthy one's clothes: refuse it.
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { error: 'request body must be a JSON object' };
  }
  const b = input;

  const title = boundedString(b.title, 'title', LIMITS.title, '');
  if (title.error) return { error: title.error };
  const body = boundedString(b.body, 'body', LIMITS.body, '');
  if (body.error) return { error: body.error };
  const tag = boundedString(b.tag, 'tag', LIMITS.tag, undefined);
  if (tag.error) return { error: tag.error };

  const url = classifyUrl(b.url);
  if (url.error) return { error: url.error };

  // Explicit category is normalized (trim + lowercase) exactly as before, but a
  // category that does not fit the bound is refused instead of sliced: a
  // truncated bucket name silently invents a new filter chip.
  let category;
  if (typeof b.category === 'string' && b.category.trim()) {
    const c = b.category.trim().toLowerCase();
    if (Buffer.from(c, 'utf8').toString('utf8') !== c) return { error: 'category contains invalid Unicode' };
    if (c.length > LIMITS.category) return { error: `category exceeds ${LIMITS.category} characters` };
    category = c;
  } else if (b.category !== undefined && b.category !== null && typeof b.category !== 'string') {
    return { error: 'category must be a string' };
  } else {
    category = inferCategory(b);
  }

  const silent = b.silent === true;
  // Optional delivery lane: omitted means every lane, exactly as before. A
  // subset names only the lanes this event may reach (now and on replay).
  let channels;
  if (b.channels !== undefined) {
    if (!Array.isArray(b.channels) || !b.channels.length || b.channels.length > CHANNELS.length
        || b.channels.some((c) => !CHANNELS.includes(c)) || new Set(b.channels).size !== b.channels.length) {
      return { error: `channels must be a non-empty list drawn from ${CHANNELS.join(', ')}` };
    }
    if (b.channels.length < CHANNELS.length) channels = CHANNELS.filter((c) => b.channels.includes(c));
  }
  const metadata = eventMetadata(b);
  if (['source', 'eventType', 'eventLabel'].some((key) => Object.hasOwn(b, key)) && !metadata) {
    return { error: 'provide a valid source, eventType and eventLabel together' };
  }

  // Explicit TTL is an integer number of seconds or a refusal — never coerced.
  // "3600", 3.5 and 0 were all silently accepted or silently replaced before.
  let ttl = TTL_DEFAULT;
  if (b.ttl !== undefined) {
    if (!Number.isInteger(b.ttl) || b.ttl < TTL_MIN || b.ttl > TTL_MAX) {
      return { error: `ttl must be an integer between ${TTL_MIN} and ${TTL_MAX} seconds` };
    }
    ttl = b.ttl;
  }

  // --- approval-capability handling (URL-driven, never category-driven) -------
  // `t` is taken here, before the capability is verified, so the expiry checked
  // below is compared against the envelope's own build time rather than against
  // a clock read later on.
  const t = Date.now();
  let wireUrl = url.url;
  let historyUrl = url.url;
  let sanitized = false;
  let capExpiresAt = null;

  if (url.sensitive) {
    // The approval page itself is harmless in history; its query never is.
    historyUrl = url.parsed.pathname;
    const cap = readCapability(url.parsed);
    if (cap.present) {
      // A stripped capability link is a dead link, not a tappable alert, so it
      // is recorded as the app's own root with an explicit `sanitized` marker
      // rather than as `/approve` (which the history UI would render as a
      // link that can never do anything).
      sanitized = true;
      historyUrl = '/';
      if (silent) {
        // A silent event never fans out, so there is no live delivery for a
        // capability to ride on. The outcome row is still worth keeping — it
        // just keeps no approval material anywhere.
        wireUrl = '/';
      } else {
        if (!cap.form) return { error: 'approval capability is malformed' };
        const live = verifyCapability(cap.form.id, cap.form.t, t);
        if (!live) return { error: 'approval capability is not valid or no longer pending' };
        capExpiresAt = live.expiresAt;
      }
    }
  }

  let exp = t + ttl * 1000;
  // A capability must never outlive the prompt it unlocks: a push that Apple
  // still holds when the pending request has already gone would deliver a tap
  // target that is guaranteed dead, and would keep the token in transit for
  // longer than the thing it authorizes exists.
  if (capExpiresAt !== null && capExpiresAt < exp) exp = capExpiresAt;
  const effectiveTtl = capExpiresAt !== null
    ? Math.max(TTL_MIN, Math.ceil((exp - t) / 1000))
    : ttl;

  const id = newId();
  const time = new Date(t).toISOString();

  const wire = {
    id,
    t,
    time,
    exp,
    title: title.value || 'Notification',
    body: body.value,
    url: wireUrl,
    category,
  };
  if (tag.value !== undefined) wire.tag = tag.value;

  const frame = JSON.stringify(wire);
  if (Buffer.byteLength(frame, 'utf8') > LIMITS.frame) {
    return { error: `notification exceeds ${LIMITS.frame} bytes once encoded` };
  }

  const history = {
    id,
    time,
    t,
    exp,
    title: wire.title,
    body: wire.body,
    url: historyUrl,
    tag: tag.value,
    category,
    silent: silent || undefined,
    sanitized: sanitized || undefined,
    ...(channels ? { channels } : {}),
    ...(metadata || {}),
  };

  // Last line: a live approval token that arrived through the title, body, tag
  // or a non-approval URL would otherwise reach both the wire and the log.
  // Checked on the HISTORY row, which is the sanitized view: every field the
  // wire carries is byte-identical there except the approval URL that was just
  // deliberately authorized above. Checked before anything is sent or written,
  // so the refusal costs nothing.
  if (containsLiveCapability(JSON.stringify(history))) {
    return { error: 'notification carries live approval material' };
  }

  return { envelope: { id, t, exp, time }, wire, frame, ttl: effectiveTtl, history };
}

// --- Legacy history ------------------------------------------------------------
// messages.json predates URL-driven sanitization, so it can hold rows written
// while a spoofed category kept `?id=..&t=..` in the log. Those rows are
// scrubbed in memory at load, which is what /api/messages then returns and what
// the next ordinary write persists. Nothing else about a row is touched and no
// write happens for the scrub alone: protected data is not rewritten just
// because the server booted.
function sanitizeStoredUrl(raw) {
  if (typeof raw !== 'string' || raw === '') return { url: raw, sanitized: false };
  let parsed;
  try { parsed = new URL(raw, URL_BASE); } catch { return { url: raw, sanitized: false }; }
  if (parsed.search === '' && parsed.hash === '') return { url: raw, sanitized: false };
  const approve = pathIsApprove(parsed.pathname);
  if (approve === true) return { url: '/', sanitized: true };
  // Undecidable encoding on a row that carries a query: drop the query, keep the
  // path. Nothing a capability could hide in survives; a normal deep link keeps
  // everything a tap needs except parameters we could not read.
  if (approve === null) {
    return { url: raw.slice(0, raw.length - parsed.search.length - parsed.hash.length) || '/', sanitized: true };
  }
  return { url: raw, sanitized: false };
}

// A capability can also sit in a legacy row's text: the watcher's own body used
// to read "tap /approve?id=..&t=..". Each whitespace/quote-delimited token that
// definitively resolves to the approval page carrying parameters is replaced by
// the app root. Only `true` scrubs here (never the undecidable `null`), so
// ordinary prose that merely contains a stray `%` is left exactly as written.
// None of this consults pendingUac: a restart empties that map, and a rule that
// depended on it would silently stop scrubbing the rows it exists for.
const TEXT_FIELDS = ['title', 'body', 'tag'];
function scrubCapabilityText(value) {
  if (typeof value !== 'string') return { value, sanitized: false };
  if (!value.includes('?') && !value.includes('#')) return { value, sanitized: false };
  let sanitized = false;
  const out = value.split(/(\s+)/).map((tok) => {
    if (!tok.includes('?') && !tok.includes('#')) return tok;
    const trimmed = tok.replace(/^["'(<]+/, '').replace(/["')>.,]+$/, '');
    if (!trimmed) return tok;
    let parsed;
    try { parsed = new URL(trimmed, URL_BASE); } catch { return tok; }
    if (parsed.search === '' && parsed.hash === '') return tok;
    if (pathIsApprove(parsed.pathname) !== true) return tok;
    sanitized = true;
    return tok.replace(trimmed, '/');
  }).join('');
  return { value: out, sanitized };
}

// Always { rows, changed }: the caller reads `.rows`, and a JSON file holding a
// valid non-array (an object, a string) used to return a bare [] here and leave
// the server running with `messages` undefined.
function sanitizeHistory(rows) {
  if (!Array.isArray(rows)) return { rows: [], changed: 0 };
  let changed = 0;
  const out = rows.filter((row) => row && typeof row === 'object' && !Array.isArray(row))
    .slice(-300).map((row) => {
    const s = sanitizeStoredUrl(row.url);
    const patch = {};
    let dirty = s.sanitized;
    if (s.sanitized) patch.url = s.url;
    for (const f of TEXT_FIELDS) {
      const scrub = scrubCapabilityText(row[f]);
      if (scrub.sanitized) { patch[f] = scrub.value; dirty = true; }
    }
    if (!dirty) return row;
    changed += 1;
    return { ...row, ...patch, sanitized: true };
  });
  return { rows: out, changed };
}

// --- Message log: capped history of everything sent, shown in the webapp -----
const MSG_CAP = 300;
// History only — a corrupt log must not block startup or delivery.
let messages;
try {
  messages = readJSON('messages.json', []);
} catch (e) {
  console.error(`[init] message history unreadable, starting empty: ${e.message}`);
  messages = [];
}
// Rows written before sensitivity was decided from the URL can still hold a
// one-time approval capability (a caller only had to claim a category other
// than "uac"). Scrub those in memory now: that is what /api/messages returns,
// and the next ordinary write persists the scrubbed array. Deliberately no
// write here — booting is not a reason to rewrite protected data.
{
  const scrubbed = sanitizeHistory(messages);
  messages = scrubbed.rows;
  if (scrubbed.changed) {
    console.log(`[init] sanitized ${scrubbed.changed} legacy history row(s) in memory`);
  }
}
// History is best-effort: these run inside async /send and /api/selftest
// handlers that have no .catch, so a full disk or a bind-mount hiccup would
// become an unhandled rejection and kill the process mid-delivery.
function persistMessages() {
  try {
    writeJSON('messages.json', messages);
  } catch (e) {
    console.error('[log] could not persist message history:', e.message);
  }
}

// Arrival order is history order. The row used to be appended after the awaited
// fanout, so two concurrent sends landed in whatever order Apple answered in —
// a slow first send and a fast second one swapped places, and a receiver that
// resumes from history replayed them backwards. The row (already carrying the
// id that is about to go on the wire) is registered here, in the order the
// requests arrived, and only its delivery outcome is filled in later.
function registerMessage(row) {
  messages.push({ ...row, delivered: null, total: null, pending: true });
  if (messages.length > MSG_CAP) messages = messages.slice(-MSG_CAP);
  persistMessages();
}

// Update in place, by id, never by position: the array may have been capped or
// cleared while this delivery was in flight, and an append here would put the
// row back in completion order — the exact reordering registerMessage avoids.
function settleMessage(id, r) {
  const i = messages.findIndex((m) => m && m.id === id);
  if (i === -1) return;
  const row = { ...messages[i], delivered: r.delivered, total: r.total };
  if (r.summary) row.webpushSummarized = true;
  delete row.pending;
  messages[i] = row;
  persistMessages();
}

// --- UAC remote-approval capability -------------------------------------------
// The Windows UAC watcher "arms" a pending approval when a prompt appears; the
// push it sends links to /approve?id=..&t=.., where a deliberate tap records a
// decision. The watcher polls the decision and injects the keystroke. Security:
// the per-request token `t` is a single-use, unguessable capability that is only
// valid for UAC_TTL_MS and only while the prompt is still on screen; the whole
// origin is reachable on loopback only. State is in-memory, so a server
// restart cancels anything pending (fail-safe: no stale approval survives).
const UAC_TTL_MS = 120 * 1000;
const pendingUac = new Map(); // id -> { token, requester, created, decision, decidedAt }

function uacGc() {
  const now = Date.now();
  for (const [id, e] of pendingUac) if (now - e.created > UAC_TTL_MS) pendingUac.delete(id);
}
const uacExpired = (e) => Date.now() - e.created > UAC_TTL_MS;
// Constant-time-ish token compare (lengths are equal in practice).
function tokenOk(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  try { return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b)); } catch { return false; }
}

// The two questions buildEnvelope() above asks about approval state. Declared
// here, next to the map they read, and hoisted to where the envelope uses them.
// `now` is the envelope's own build time, taken before this call: the window is
// judged against the moment the notification is actually being built, because a
// window that has already closed cannot be clamped into a valid one — it would
// ship a spent token with a minimum one-second TTL. A decided request is spent
// the same way (/api/uac/decide is single-use), so pushing it again would hand
// a phone a tap target that can only answer `already: true`.
function verifyCapability(id, t, now) {
  const e = pendingUac.get(id);
  if (!e || e.decision) return null;
  const expiresAt = e.created + UAC_TTL_MS;
  if (expiresAt <= now) return null;
  if (!tokenOk(t, e.token)) return null;
  return { expiresAt };
}
function containsLiveCapability(text) {
  for (const e of pendingUac.values()) {
    if (!uacExpired(e) && text.includes(e.token)) return true;
  }
  return false;
}

// The long-lived send token gates every watcher/tool route below. Every check
// goes through tokenOk(): a direct !==/=== short-circuits on the first
// mismatching byte, and tokenOk also refuses the non-string values Express can
// produce from a repeated query parameter (?token=a&token=b arrives as an
// array, which would never equal the token string anyway but now fails closed
// the same way as any other bad token).
// Header only: a token in a URL lands in access logs, history and proxies.
const sendTokenOk = (req) => tokenOk(req.get('X-Token') || '', SEND_TOKEN);

// Deliver to a snapshot of enabled recipients. Changes during await must never
// attach one recipient's result to a newly inserted or removed array entry.
async function fanout(payload, opts, targetId = null) {
  // A QA lease is deliberately unable to contact Apple even if a synthetic
  // subscription is added later.  The release runtime also places QA on an
  // internal Docker network, making this a defence-in-depth boundary.
  if (DELIVERY_MODE === 'disabled') {
    return { delivered: 0, total: 0, pruned: 0, disabled: true };
  }
  const recipients = subs.filter((s) => targetId ? destinationId(s.endpoint) === targetId : destinations.enabled(s)).slice();
  const adapted = webPushPayload(payload);
  const results = await Promise.allSettled(recipients.map((s) => webpush.sendNotification(s, adapted.frame,
    { ...opts, timeout: 15000, contentEncoding: 'aes128gcm' })));
  const dead = new Set();
  const at = new Date().toISOString();
  const outcomes = [];
  results.forEach((r, i) => {
    const subscription = recipients[i];
    const code = r.status === 'fulfilled' ? (r.value && r.value.statusCode) : (r.reason && r.reason.statusCode);
    const statusCode = Number.isInteger(code) && code >= 100 && code <= 599 ? code : null;
    outcomes.push({ subscription, outcome: { at, statusCode, summary: adapted.summary,
      state: r.status === 'fulfilled' ? 'accepted' : (code === 404 || code === 410 ? 'expired' : 'failed') } });
    if (r.status === 'rejected') {
      if (code === 404 || code === 410) dead.add(subKey(subscription));
      else console.error(`[send] push request failed (${statusCode || 'network error'})`);
    }
  });
  try { destinations.outcomes(outcomes); } catch { console.error('[send] could not persist destination outcomes'); }
  if (dead.size) {
    // Awaited from the async /send handler: an unguarded write failure here
    // would surface as an unhandled rejection and take the process down.
    try { replaceSubs(subs.filter((s) => !dead.has(subKey(s)))); destinations.pruneMetadata(); }
    catch { console.error('[send] could not persist pruned subscriptions'); }
  }
  const ok = results.filter((r) => r.status === 'fulfilled').length;
  return { delivered: ok, total: results.length, pruned: dead.size, summary: adapted.summary };
}

// --- Native receiver lane (wp-9pt) ---------------------------------------------
// The second delivery lane, in native.js: one bearer-only WebSocket on the http
// listener created at the bottom of this file, so it adds no port and no
// service. `native` is assigned there; every route below runs long after that.
let native = null;

// Native receivers see the same envelope, synchronously, after the history row
// is registered and BEFORE the awaited VAPID fanout — so the native lane is
// never behind Apple and history, wire and stream share one order. Never for a
// silent event, and never fatal: a broken native lane must not cost a push.
const nativeDeliver = (wire) => {
  if (!native) return;
  try { native.deliver(wire); } catch { console.error('[native] delivery failed'); }
};

// Decide once before history registration. Producer-silent events stay history
// only; device policy adds its own reason rather than claiming device delivery.
function forwardingHistory(built) {
  if (built.history.silent) return { blocked: false };
  const decision = forwarding.decide(built.history);
  if (decision.blocked) {
    built.history = { ...built.history, silent: true, forwardingBlocked: true,
      forwardingReason: decision.reason,
      ...(decision.ruleId ? { forwardingRuleId: decision.ruleId } : {}) };
  }
  return decision;
}

// A deliberate operator test is a fixed one-device action, separate from
// automatic forwarding. Mark it permanently non-replayable so reconnecting
// receivers (including other devices) cannot acquire this private target test.
const destinationTests = new Map();
async function testDestination(id) {
  const web = /^[a-f0-9]{64}$/.test(id);
  const nativeId = /^native:([a-f0-9]{16})$/.exec(id)?.[1];
  if (!web && !nativeId) return { status: 404, error: 'destination not found' };
  const destination = (web ? destinations.list() : native.dashboardSnapshot().roster).find((entry) => entry.id === id);
  if (!destination) return { status: 404, error: 'destination not found' };
  const now = Date.now();
  for (const [key, at] of destinationTests) if (now - at >= 10000) destinationTests.delete(key);
  if (destinationTests.has(id)) return { status: 429, error: 'wait 10 seconds before testing this destination again' };
  destinationTests.set(id, now);
  const built = buildEnvelope({ title: 'Test notification', body: `Test push for ${destination.label || 'this device'}.`,
    source: 'webpush', eventType: 'destination.test', eventLabel: 'Device test', ttl: 60 });
  if (built.error) return { status: 503, error: 'destination test could not be prepared' };
  built.history = { ...built.history, silent: true, test: true, testTargetId: id };
  registerMessage(built.history);
  let result;
  if (DELIVERY_MODE === 'disabled') result = { state: 'disabled', delivered: 0, total: 0 };
  else if (web) {
    const outcome = await fanout(built.frame, { TTL: built.ttl }, id);
    result = { state: outcome.delivered ? 'accepted' : 'failed', delivered: outcome.delivered, total: outcome.total };
  } else if (!destination.enabled) result = { state: 'disabled', delivered: 0, total: 0 };
  else {
    const sent = native.deliver(built.wire, nativeId);
    result = { state: sent ? 'sent' : 'offline', delivered: sent, total: destination.connections };
  }
  const channel = web ? 'webpush' : 'native';
  const record = messages.find((entry) => entry.id === built.history.id);
  if (record) record.testResult = { channel, ...result };
  // Native client counts are not Web Push provider acceptance.
  settleMessage(built.history.id, web ? result : { delivered: 0, total: 0 });
  return { status: 200, ok: true, test: { id: built.history.id, channel, ...result } };
}

const app = express();
app.disable('x-powered-by');

// Host allowlist (DNS rebinding): loopback names only (plus FQDN when set).
// WEBPUSH_EXTRA_HOSTS (comma list of hostnames) is for disposable QA lanes.
const ALLOWED_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', FQDN.toLowerCase(),
  ...String(process.env.WEBPUSH_EXTRA_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean)]);
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);
function hostParts(req) {
  const raw = req.headers.host;
  if (typeof raw !== 'string') return null;
  const m = /^(\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/i.exec(raw);
  return m ? { name: m[1].toLowerCase(), port: m[2] } : null;
}
app.use((req, res, next) => {
  const h = hostParts(req);
  if (!h || !ALLOWED_HOSTNAMES.has(h.name)) return res.status(403).json({ error: 'host not allowed' });
  next();
});
// A request that came through a reverse proxy carries
// forwarding/identity headers; a genuine local call does not. The container
// sees the docker gateway rather than 127.0.0.1, so headers + Host are the signal.
const requireLocal = (req, res, next) => {
  const h = hostParts(req);
  const proxied = Object.keys(req.headers).some((k) => k === 'x-forwarded-for' || k === 'forwarded'
    || k === 'x-forwarded-host');
  if (!h || !LOOPBACK_HOSTNAMES.has(h.name) || proxied) return res.status(403).json({ error: 'local access only' });
  next();
};
const requireDashboard = createDashboardAuthorizer(DASHBOARD_TOKEN);

// Enrollment window: new subscriptions are closed by default. The operator opens
// a short window from the local machine (tools/enroll.py); it closes after the
// first new destination or on expiry. In-memory on purpose: a restart closes it.
const ENROLL_MAX_MINUTES = 30;
let enrollmentUntil = 0;
const enrollmentOpen = () => Date.now() < enrollmentUntil;
app.use(express.json({ limit: '64kb', verify: (req, _res, buffer) => {
  // Express also initializes req.body={} when no JSON was supplied. Fixed
  // management actions must distinguish an explicit {} from an ignored body.
  req.hasJsonBody = buffer.length > 0;
} }));
app.use(express.static(path.join(__dirname, 'public'), {
  extensions: ['html'],
  // HTML is served no-cache so page updates (e.g. the approval flow) always take
  // on the next open; hashed/query-busted assets keep their default caching.
  setHeaders: (res, p) => { if (p.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache'); },
}));

app.get('/health', (_req, res) => res.json({
  ok: true,
  subscribers: subs.length,
  deliveryMode: DELIVERY_MODE,
  // Lane-restricted /send support; older releases deliver to every lane.
  channels: CHANNELS,
}));

// Secret-free immutable identity used by QA and production status probes.  It
// intentionally exposes no VAPID material, send token, subscription, message,
// requester, or approval capability.
app.get('/api/release', (_req, res) => res.json({
  buildId: RELEASE_BUILD_ID,
  sourceRevision: RELEASE_SOURCE_REVISION,
  releaseDigest: RELEASE_DIGEST,
  deliveryMode: DELIVERY_MODE,
}));

// Public VAPID key — the browser needs it as the applicationServerKey.
app.get('/api/vapidPublicKey', (_req, res) => res.type('text/plain').send(vapid.publicKey));

// Enrollment window control: loopback-only AND dashboard credential.
app.get('/api/enroll', requireLocal, requireDashboard, (_req, res) => res.json({
  ok: true, open: enrollmentOpen(), remainingMs: Math.max(0, enrollmentUntil - Date.now()) }));
app.post('/api/enroll', requireLocal, requireDashboard, (req, res) => {
  const minutes = Number(req.body && req.body.minutes);
  if (!Number.isFinite(minutes) || minutes < 0 || minutes > ENROLL_MAX_MINUTES) {
    return res.status(400).json({ error: `minutes must be 0..${ENROLL_MAX_MINUTES}` });
  }
  enrollmentUntil = minutes > 0 ? Date.now() + Math.round(minutes * 60000) : 0;
  console.log(`[enroll] window ${minutes > 0 ? `opened for ${minutes} min` : 'closed'}`);
  res.json({ ok: true, open: enrollmentOpen(), remainingMs: Math.max(0, enrollmentUntil - Date.now()) });
});

// Save a browser's push subscription (idempotent by endpoint). Closed by
// default: only a reconcile of an endpoint already on file, or an open window.
app.post('/api/subscribe', (req, res) => {
  try {
    const known = !!(req.body && typeof req.body.endpoint === 'string' && subs.some((x) => x.endpoint === req.body.endpoint));
    const { status, ...body } = destinations.subscribe(req.body, { allowNew: enrollmentOpen() });
    if (status === 201 && !known && enrollmentOpen()) { enrollmentUntil = 0; console.log('[enroll] new destination enrolled; window closed'); }
    res.status(status).json(body);
  } catch { res.status(503).json({ error: 'could not persist subscription' }); }
});

app.post('/api/unsubscribe', requireDashboard, (req, res) => {
  try {
    const { status, ...body } = destinations.unsubscribe(req.body && req.body.endpoint);
    res.status(status).json({ ...body, subscribers: subs.length });
  } catch { res.status(503).json({ error: 'could not persist subscription change' }); }
});

// Notification history for the in-app log. Dashboard credential required.
app.get('/api/messages', requireDashboard, (req, res) => {
  // Missing, non-numeric or non-positive -> default (a negative limit used to
  // become slice(N), dropping the N oldest rows and returning the rest).
  const requested = parseInt(req.query.limit, 10);
  const limit = Math.min(requested > 0 ? requested : 100, MSG_CAP);
  // Backfill category for entries logged before categories existed.
  res.json(messages.slice(-limit).reverse() // newest first
    .map((m) => describeEvent(m.category ? m : { ...m, category: inferCategory(m) })));
});

// History for an enrolled phone's own page. Its push subscription is the
// credential, sent in the body so it never reaches a URL or access log. It
// covers what that phone was sent since it enrolled, plus history-only entries.
app.post('/api/device/messages', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const device = destinations.authenticate(req.body);
  if (!device) return res.status(401).json({ error: 'device is not enrolled' });
  const rows = messages.filter((m) => !m.forwardingBlocked && wantsChannel(m, 'webpush')
    && (!m.test || m.testTargetId === device.id) && (!device.since || m.time >= device.since));
  res.json(rows.slice(-100).reverse().map(({ id, time, title, body, url, silent, test }) => (
    { id, time, title, body, url, silent, test })));
});

// Wipes the shared log for every device; subscriptions stay untouched.
app.delete('/api/messages', requireDashboard, (_req, res) => {
  messages = [];
  writeJSON('messages.json', messages);
  console.log('[messages] history cleared');
  res.json({ ok: true });
});

// Fixed test push to already-subscribed devices. Dashboard credential required.
app.post('/api/selftest', requireDashboard, async (_req, res) => {
  const built = buildEnvelope(
    { title: 'Crozen Push', body: 'Test notification ✓ it works.', url: '/', category: 'other', ttl: 60 });
  // A fixed message cannot fail the bounds; refusing loudly beats sending a
  // half-built payload if that ever stops being true.
  if (built.error) return res.status(500).json({ error: built.error });
  const decision = forwardingHistory(built);
  registerMessage(built.history);
  if (!decision.blocked) nativeDeliver(built.wire);
  const r = decision.blocked ? { delivered: 0, total: 0, pruned: 0, blocked: true }
    : await fanout(built.frame, { TTL: built.ttl });
  settleMessage(built.history.id, r);
  console.log(`[selftest] ${built.history.id} -> ${r.delivered}/${r.total} delivered`);
  res.json({ ok: true, id: built.history.id, ...r });
});

// Arm a pending UAC approval. Watcher-only (send token). Mints the one-time
// capability and returns the relative approve path to embed in the push.
app.post('/api/uac/arm', (req, res) => {
  if (!sendTokenOk(req)) return res.status(401).json({ error: 'bad token' });
  uacGc();
  const id = crypto.randomBytes(6).toString('base64url');
  const token = crypto.randomBytes(24).toString('base64url');
  pendingUac.set(id, {
    token,
    requester: String((req.body && req.body.requester) || 'an application').slice(0, 200),
    created: Date.now(),
    decision: null,
    decidedAt: null,
  });
  console.log(`[uac] armed ${id} for "${pendingUac.get(id).requester}"`);
  res.json({ ok: true, id, token, path: `/approve?id=${id}&t=${token}`, ttlMs: UAC_TTL_MS });
});

// State for the approve page (validated by the per-request token).
app.get('/api/uac/state', (req, res) => {
  const e = pendingUac.get(String(req.query.id || ''));
  if (!e || !tokenOk(String(req.query.t || ''), e.token)) return res.status(404).json({ error: 'not found' });
  res.json({
    ok: true,
    requester: e.requester,
    decision: e.decision,
    expired: uacExpired(e),
    remainingMs: Math.max(0, UAC_TTL_MS - (Date.now() - e.created)),
  });
});

// Record an approve/deny decision. Authorized by the per-request token (what the
// phone has) OR the send token (the trusted watcher/tools). Single-use.
app.post('/api/uac/decide', (req, res) => {
  const b = req.body || {};
  const e = pendingUac.get(String(b.id || ''));
  if (!e) return res.status(404).json({ error: 'not found' });
  const bySendToken = tokenOk(req.get('X-Token') || '', SEND_TOKEN);
  if (!bySendToken && !tokenOk(String(b.t || ''), e.token)) return res.status(401).json({ error: 'bad token' });
  if (uacExpired(e)) return res.status(410).json({ error: 'expired' });
  // Action must be explicit — never default to approve (a malformed or
  // speculative request must not elevate).
  if (b.action !== 'approve' && b.action !== 'deny') return res.status(400).json({ error: 'action must be approve or deny' });
  const action = b.action;
  if (e.decision) return res.json({ ok: true, decision: e.decision, already: true });
  e.decision = action;
  e.decidedAt = Date.now();
  console.log(`[uac] ${b.id} decided: ${action}`);
  res.json({ ok: true, decision: action });
});

// List current pending approvals (send token). Never exposes the per-request
// token — just id/requester/decision, for the watcher and diagnostics.
app.get('/api/uac/pending', (req, res) => {
  if (!sendTokenOk(req)) return res.status(401).json({ error: 'bad token' });
  uacGc();
  res.json([...pendingUac].map(([id, e]) => ({
    id, requester: e.requester, decision: e.decision,
    ageMs: Date.now() - e.created, expired: uacExpired(e),
  })));
});

// Watcher polls the decision (send token). Reports decision + expiry.
app.get('/api/uac/poll', (req, res) => {
  if (!sendTokenOk(req)) return res.status(401).json({ error: 'bad token' });
  const e = pendingUac.get(String(req.query.id || ''));
  if (!e) return res.json({ ok: true, decision: null, gone: true });
  res.json({ ok: true, decision: e.decision, expired: uacExpired(e) });
});

// Clear a resolved/abandoned pending entry (send token). Called by the watcher
// once the prompt closes, so tokens never linger past their prompt.
app.post('/api/uac/clear', (req, res) => {
  if (!sendTokenOk(req)) return res.status(401).json({ error: 'bad token' });
  pendingUac.delete(String((req.body && req.body.id) || ''));
  res.json({ ok: true });
});

// ADMIN diagnostic for the native lane: bounded counters and a small receipt
// sample, guarded by the send token in a single X-Token header. A native
// receive credential cannot read it — it never holds the send token.
app.get('/api/native/receipts', (req, res) => {
  if (!native) return res.status(503).json({ error: 'native lane not started' });
  return native.receipts(req, res);
});

// Fire a notification to every subscriber. This is the ntfy replacement.
// (Send locally to 127.0.0.1:8093.)
//   ./send.sh "Build done" "lap 2 finished" "/"
// The local helper keeps the sender credential out of command arguments.
app.post('/send', async (req, res) => {
  if (!sendTokenOk(req)) return res.status(401).json({ error: 'bad token' });

  // One envelope, decided before anything is sent or written: id, t, ISO time,
  // exp, every bound, and what the history row is allowed to keep. A refusal
  // here has touched neither a device nor messages.json.
  const built = buildEnvelope(req.body === undefined ? {} : req.body);
  if (built.error) return res.status(400).json({ error: built.error });
  const decision = forwardingHistory(built);
  const msg = built.history;

  // Registered before the await below, so history keeps the order the requests
  // arrived in rather than the order Apple happened to answer in.
  registerMessage(msg);
  if (!msg.silent && wantsChannel(msg, 'native')) nativeDeliver(built.wire);
  // silent: record in the in-app history only — no push to any device. Used by
  // the UAC watcher to log the prompt's outcome without a second buzz.
  const r = msg.silent
    ? { delivered: 0, total: 0, pruned: 0, ...(decision.blocked ? { blocked: true } : {}) }
    : !wantsChannel(msg, 'webpush') ? { delivered: 0, total: 0, pruned: 0 }
    : await fanout(built.frame, { TTL: built.ttl });
  settleMessage(msg.id, r);
  // Never the title, body, URL or any token: this log is read by anything that
  // can read the container's stdout. The envelope id is the handle for anyone
  // correlating a push with its history row.
  console.log(`[send] ${msg.id} [${msg.category}${msg.silent ? ', silent' : ''}] -> ${r.delivered}/${r.total} delivered, ${r.pruned} pruned`);
  res.json({ ok: true, id: msg.id, ...r });
});

const httpServer = http.createServer(app);
// One listener, one port: the native lane upgrades /api/native/stream on the
// socket the PWA already uses. No new TCP listener, no new service, no new
// egress path.
native = attachNative({
  server: httpServer,
  dataDir: DATA_DIR,
  sendToken: SEND_TOKEN,
  forbiddenTokens: [DASHBOARD_TOKEN],
  history: () => messages,
  canReplay: (row) => wantsChannel(row, 'native') && !forwarding.decide({ ...row, category: row.category || inferCategory(row) }).blocked,
});
attachDashboard({ app, token: DASHBOARD_TOKEN, registry: destinations, forwarding, testDestination,
  history: () => messages.slice(-MSG_CAP).reverse().map((m) => describeEvent(m.category ? m : { ...m, category: inferCategory(m) })),
  release: () => ({ buildId: RELEASE_BUILD_ID, sourceRevision: RELEASE_SOURCE_REVISION,
    releaseDigest: RELEASE_DIGEST, deliveryMode: DELIVERY_MODE }),
  native: () => native.dashboardSnapshot(),
});
httpServer.listen(PORT, '127.0.0.1', () => {
  console.log(`[webpush] http on 127.0.0.1:${PORT} (loopback only; host ${FQDN})`);
  console.log('[webpush] token   loaded (value intentionally not logged)');
  console.log('[webpush] vapid   loaded (key material intentionally not logged)');
  console.log(`[webpush] release ${RELEASE_BUILD_ID} ${RELEASE_DIGEST} (${DELIVERY_MODE})`);
});
