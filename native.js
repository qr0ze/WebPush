'use strict';
// native.js — the bounded native receiver stream (wp-9pt).
//
// A second delivery lane beside the iPhone's VAPID fanout. A native client
// (Android foreground service, desktop) holds ONE WebSocket open on this
// server's EXISTING http listener and receives the same wp-xqk envelope frames,
// a bounded resume window and nothing else. It adds no port, no TCP listener,
// no service and no Tor path.
//
// Everything here fails closed for the native lane ONLY. A missing, malformed,
// world-readable or foreign-owned receiver file disables native receivers and
// leaves iPhone push, history and the UAC bridge exactly as they were. The file
// is never written by this module: enrollment is provisioned out of band.
//
// A receive credential is strictly weaker than the send token: it can subscribe
// to already-decided notifications and acknowledge them. The bearer itself
// cannot send, approve, decide or delete anything. A separately minted one-use
// UAC capability may accompany a live notification; receipts never exercise it,
// and neither that URL nor its sanitized history row is replayed.
// The send token is explicitly refused on
// this route even if a malformed enrollment copied its digest in.
//
// NOTE ON REACH: this module is a real build input. It is named in the
// Dockerfile COPY, unblocked in .dockerignore and copied into release.py's
// build context, and `release.py check` fails if any of those three stops being
// true — so a module that exists only in the working tree cannot ship.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { WebSocket, WebSocketServer } = require('ws');

// --- The contract, all of it numeric ------------------------------------------
const PATHNAME = '/api/native/stream';
const SUBPROTOCOL = 'croze-push.v1';
const STATE_FILE = 'native-receivers.json';

const STATE_MAX_BYTES = 8192;
const MAX_RECEIVERS = 8;
const MAX_CONNS_TOTAL = 8;
const MAX_CONNS_PER_RECEIVER = 2;
const MAX_BUFFERED_BYTES = 65536;
const MAX_INBOUND_BYTES = 512;   // also ws's maxPayload, so the parser refuses first
const MAX_FRAME_BYTES = 8192;    // the wp-xqk envelope bound, preserved on this wire
const META_MAX_BYTES = 512;
const HEARTBEAT_MS = 60000;
const PONG_GRACE_MS = 30000;
const STATE_POLL_MS = 5000;
const REPLAY_CAP = 300;          // matches server.js MSG_CAP: the retained window
const DELIVERED_CAP = 300;       // per connection, ids a receipt may refer to
const RECEIPT_WINDOW_MS = 60000;
// At most this many inbound messages in ANY 60 seconds, per connection, on a
// sliding window (see onMessage). 300 replayed messages x 2 states, plus
// headroom: enough for a full catch-up, far below anything that could keep this
// process busy, and the same ceiling wherever the minute happens to fall.
const RECEIPT_RATE_LIMIT = 800;
const RECEIPTS_RETAINED = 600;
const RECEIPT_SAMPLE = 50;

const RECEIVER_ID_RE = /^[0-9a-f]{16}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
// A canonical base64url encoding of 32 random bytes is exactly 43 characters
// with no padding. The shape is necessary but NOT sufficient: see bearerToken.
const TOKEN_BYTES = 32;
const BEARER_RE = /^Bearer ([A-Za-z0-9_-]{43})$/;
// server.js mints ids as randomBytes(12).toString('base64url') -> 16 characters.
const EVENT_ID_RE = /^[A-Za-z0-9_-]{16}$/;

const RECEIPT_STATES = new Set(['received', 'notification-posted']);

// 43 base64url characters carry 258 bits and a 32-byte credential is 256, so
// the last character has 2 bits that decode to nothing: FOUR spellings share
// every byte, and shape alone therefore proves nothing. Exactly one of the four
// is canonical, and only that one is a credential this server could have
// minted: decode, insist on 32 bytes, re-encode and demand the text back. The
// three near-misses are refused here, before any digest is computed, so one
// cannot ride an enrolled digest in even if a malformed enrollment stored the
// hash of a non-canonical spelling.
function bearerToken(headerValue) {
  const m = BEARER_RE.exec(String(headerValue));
  if (!m) return null;
  const text = m[1];
  let bytes;
  try { bytes = Buffer.from(text, 'base64url'); } catch { return null; }
  if (bytes.length !== TOKEN_BYTES) return null;
  if (bytes.toString('base64url') !== text) return null;
  return text;
}

const sha256 = (s) => crypto.createHash('sha256').update(String(s), 'utf8').digest();
// Both operands are fixed-width digests, so length never leaks and the compare
// is always the full 32 bytes.
const sameDigest = (a, b) => a.length === b.length && crypto.timingSafeEqual(a, b);

// Header reads go through rawHeaders, not req.headers: express/node fold a
// repeated header into one comma-joined string, which would let a second
// Authorization or X-Last-Event-ID ride along unseen. Here a duplicate is
// counted and refused.
function rawHeader(req, name) {
  const lower = name.toLowerCase();
  const raw = (req && req.rawHeaders) || [];
  let count = 0;
  let value = null;
  for (let i = 0; i + 1 < raw.length; i += 2) {
    if (String(raw[i]).toLowerCase() === lower) { count += 1; value = raw[i + 1]; }
  }
  return { count, value };
}

// --- Receiver state ------------------------------------------------------------
// DATA_DIR/native-receivers.json, read-only from this process's point of view.
// Shape is exact: an unknown key, a short digest, a duplicate handle or a mode
// that is not 0600 disables the whole native lane rather than being repaired.

function badState(reason) {
  return { ok: false, present: true, reason, receivers: new Map() };
}

// Read the enrollment through ONE descriptor, never through the path twice.
// A stat-then-read-the-path pair is a race: whatever was checked can be renamed
// or symlinked away before the read, so the bytes that arrive are not the bytes
// that passed. Here the descriptor is opened first, with O_NOFOLLOW so a
// symlink swapped in at any moment before the open is refused rather than
// followed, and O_NONBLOCK so a FIFO left at this path cannot park the process
// forever waiting for a writer. Every check then runs on that descriptor, the
// read is bounded to one byte past the limit, and the file is re-stat'd
// afterwards: an inode, size, mode, owner or timestamp that moved under the
// read means the bytes are not a coherent snapshot, so the lane fails closed
// rather than acting on half of two files.
function loadState(file) {
  const O = fs.constants;
  let fd;
  try {
    fd = fs.openSync(file, O.O_RDONLY | (O.O_NOFOLLOW || 0) | (O.O_NONBLOCK || 0));
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') {
      return { ok: true, present: false, reason: 'absent', receivers: new Map() };
    }
    // ELOOP is exactly O_NOFOLLOW refusing a symlink at the final component.
    if (e.code === 'ELOOP') return badState('symlink');
    if (e.code === 'EISDIR') return badState('not-a-regular-file');
    return badState('unreadable');
  }
  try {
    return readState(fd, file);
  } finally {
    try { fs.closeSync(fd); } catch { /* already gone */ }
  }
}

function readState(fd, file) {
  let before;
  try { before = fs.fstatSync(fd, { bigint: true }); } catch { return badState('unreadable'); }
  if (!before.isFile()) return badState('not-a-regular-file');
  if ((Number(before.mode) & 0o777) !== 0o600) return badState('not-private');
  if (typeof process.getuid === 'function' && Number(before.uid) !== process.getuid()) {
    return badState('foreign-owner');
  }
  if (before.size > BigInt(STATE_MAX_BYTES)) return badState('too-large');

  // One byte past the bound: a file that grows under the read overflows into it
  // and is refused, instead of being silently truncated into different JSON.
  const buf = Buffer.allocUnsafe(STATE_MAX_BYTES + 1);
  let len = 0;
  while (len < buf.length) {
    let n;
    try { n = fs.readSync(fd, buf, len, buf.length - len, null); } catch { return badState('unreadable'); }
    if (n === 0) break;
    len += n;
  }
  if (len > STATE_MAX_BYTES) return badState('too-large');

  // Same inode, same length, same bytes (by nanosecond mtime), same permissions
  // and same owner as when the checks ran...
  let after;
  try { after = fs.fstatSync(fd, { bigint: true }); } catch { return badState('unreadable'); }
  if (after.ino !== before.ino || after.dev !== before.dev || after.size !== before.size
    || after.mode !== before.mode || after.uid !== before.uid
    || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) {
    return badState('mutated');
  }
  if (BigInt(len) !== after.size) return badState('mutated');
  // ...and the pathname still names that inode, so a file renamed over the
  // enrollment cannot be read as the enrollment.
  let onPath;
  try { onPath = fs.lstatSync(file, { bigint: true }); } catch { return badState('path-changed'); }
  if (onPath.ino !== after.ino || onPath.dev !== after.dev) return badState('path-changed');

  const raw = buf.toString('utf8', 0, len);
  let doc;
  try { doc = JSON.parse(raw); } catch { return badState('invalid-json'); }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return badState('not-an-object');
  const keys = Object.keys(doc).sort();
  if (keys.length !== 2 || keys[0] !== 'receivers' || keys[1] !== 'schema') return badState('unknown-fields');
  if (doc.schema !== 1) return badState('unknown-schema');
  if (!Array.isArray(doc.receivers)) return badState('receivers-not-an-array');
  if (doc.receivers.length > MAX_RECEIVERS) return badState('too-many-receivers');

  const receivers = new Map();
  const digests = new Set();
  for (const entry of doc.receivers) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return badState('receiver-not-an-object');
    const ek = Object.keys(entry).sort();
    if (ek.length !== 3 || ek[0] !== 'enabled' || ek[1] !== 'id' || ek[2] !== 'token_sha256') {
      return badState('receiver-unknown-fields');
    }
    if (typeof entry.id !== 'string' || !RECEIVER_ID_RE.test(entry.id)) return badState('receiver-bad-id');
    if (typeof entry.token_sha256 !== 'string' || !SHA_RE.test(entry.token_sha256)) return badState('receiver-bad-digest');
    if (typeof entry.enabled !== 'boolean') return badState('receiver-bad-enabled');
    // A repeated handle or a shared digest makes "which receiver is this" and
    // "is this one revoked" undecidable, so it is refused rather than resolved.
    if (receivers.has(entry.id) || digests.has(entry.token_sha256)) return badState('duplicate-receiver');
    digests.add(entry.token_sha256);
    receivers.set(entry.id, {
      id: entry.id,
      enabled: entry.enabled,
      digestHex: entry.token_sha256,
      digest: Buffer.from(entry.token_sha256, 'hex'),
    });
  }
  return { ok: true, present: true, reason: 'ok', receivers };
}

// --- Replay eligibility --------------------------------------------------------
// Legacy rows predate the envelope: they have no id, no exp, or a sanitized
// placeholder. None of that is reconstructable, so such a row is simply not
// replayed. Inventing an expiry or an id here would put an unbounded, unnamed
// message on a wire whose whole contract is bounded, named messages.

// Conservative: a query, a fragment, an undecidable encoding or any spelling of
// the approval page makes a stored URL ineligible. A capability can only hide in
// one of those, and a deep link that loses a replay is a far better outcome than
// a replayed approval link.
function looksSensitive(raw) {
  if (typeof raw !== 'string' || raw === '') return false;
  if (raw.includes('?') || raw.includes('#')) return true;
  let cur = raw;
  for (let i = 0; i <= 8; i += 1) {
    if (cur.includes('?') || cur.includes('#')) return true;
    let folded;
    try { folded = cur.normalize('NFKC'); } catch { return true; }
    if (/approve/i.test(folded)) return true;
    let next;
    try { next = decodeURIComponent(cur); } catch { return true; }
    if (next === cur) return false;
    if (i === 8) return true;          // still changing after 8 layers: undecidable
    cur = next;
  }
  return true;
}

function isReplayable(row, now) {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return false;
  if (typeof row.id !== 'string' || !EVENT_ID_RE.test(row.id)) return false;
  if (!Number.isSafeInteger(row.t) || !Number.isSafeInteger(row.exp)) return false;
  if (row.t <= 0 || row.t > now + 300000 || row.exp <= now
    || row.exp <= row.t || row.exp - row.t > 86400000) return false;
  const date = new Date(row.t);
  if (!Number.isFinite(date.getTime()) || row.time !== date.toISOString()) return false;
  // A corrupt retained row must not poison every reconnect with a frame the
  // phone cannot accept. Apply the same text bounds as the publishing edge.
  for (const [key, max] of Object.entries({ title: 200, body: 2000, url: 2048, category: 24, tag: 200 })) {
    if (key === 'tag' && row[key] === undefined) continue;
    const value = row[key];
    if (typeof value !== 'string' || value.length > max
      || Buffer.from(value, 'utf8').toString('utf8') !== value) return false;
  }
  if (!row.url.startsWith('/') || row.url.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(row.url)) return false;
  if (row.silent === true || row.test === true) return false;
  if (row.sanitized === true) return false;
  // UAC is live-only: its whole value is a prompt that is still on screen, and
  // its sanitized history row is a placeholder, never a replayable alert.
  if (row.category === 'uac') return false;
  if (looksSensitive(row.url)) return false;
  return true;
}

// The exact wp-xqk wire shape, with no wrapper and no added type field, so the
// 8192-byte envelope bound means the same thing on this wire as on Apple's.
function toEnvelope(row) {
  const e = {
    id: row.id,
    t: row.t,
    time: row.time,
    exp: row.exp,
    title: row.title,
    body: row.body,
    url: row.url,
    category: row.category,
  };
  if (typeof row.tag === 'string') e.tag = row.tag;
  return e;
}

/**
 * Attach the native lane to an existing http.Server.
 *
 * @param {object} o
 * @param {import('http').Server} o.server   the server already listening for the PWA
 * @param {string}   o.dataDir               DATA_DIR; the receiver file lives here
 * @param {string}   o.sendToken             SEND_TOKEN, refused as a receive credential
 * @param {Function} o.history               () => the live message array
 * @param {Function} [o.canReplay]           current policy; in addition to immutable row eligibility
 * @param {Function} [o.log]                 counts and handles only, never content
 * @param {object}   [o.timing]              TEST ONLY: shortened heartbeat/poll/receipt clocks
 */
function attachNative({ server, dataDir, sendToken, forbiddenTokens = [], history, canReplay = () => true, log = console.log, timing = {} }) {
  const stateFile = path.join(dataDir, STATE_FILE);
  const sendTokenDigest = sha256(sendToken);
  const forbiddenDigests = [sendTokenDigest, ...forbiddenTokens.map(sha256)];
  const heartbeatMs = timing.heartbeatMs || HEARTBEAT_MS;
  const pongGraceMs = timing.pongGraceMs || PONG_GRACE_MS;
  const statePollMs = timing.statePollMs || STATE_POLL_MS;
  const receiptWindowMs = timing.receiptWindowMs || RECEIPT_WINDOW_MS;

  const conns = new Set();
  const timers = new Set();
  const receiptLog = [];
  const metrics = {
    accepted: 0,
    refused: 0,
    delivered: 0,
    replayed: 0,
    oversizeSkipped: 0,
    receiptsByState: { received: 0, 'notification-posted': 0 },
    receiptsRejected: 0,
    receiptsDuplicate: 0,
    deliveryErrors: 0,
    dropped: {},
  };
  let state = loadState(stateFile);
  let lastReason = state.reason;

  const wss = new WebSocketServer({
    noServer: true,
    clientTracking: false,          // this module keeps the only registry
    maxPayload: MAX_INBOUND_BYTES,  // an oversize inbound frame dies in the parser
    perMessageDeflate: false,       // no compression: no ratio side channel, no zlib state
    // Second, independent gate on the subprotocol: the offer must be exactly
    // this one name, so nothing can ride in beside it.
    handleProtocols: (protocols) => (protocols.size === 1 && protocols.has(SUBPROTOCOL) ? SUBPROTOCOL : false),
  });

  // Every timeout is unref'd (it must never hold the process open) and tracked
  // so close() can clear it.
  function later(fn, ms) {
    const t = setTimeout(() => { timers.delete(t); fn(); }, ms);
    if (t.unref) t.unref();
    timers.add(t);
    return t;
  }
  function clearLater(t) {
    if (!t) return;
    clearTimeout(t);
    timers.delete(t);
  }

  function note(reason) {
    metrics.dropped[reason] = (metrics.dropped[reason] || 0) + 1;
  }

  function clearPong(conn) {
    clearLater(conn.pongTimer);
    conn.pongTimer = null;
  }

  // The one teardown path: deregister and drop BOTH timers. It runs on a real
  // close as well as on a drop, so a peer that answers the close handshake
  // promptly leaves no terminate-timer ticking behind it.
  function cleanup(conn) {
    conns.delete(conn);
    clearPong(conn);
    clearLater(conn.closeTimer);
    conn.closeTimer = null;
  }

  function drop(conn, code, reason) {
    if (!conns.delete(conn)) return;
    clearPong(conn);
    note(reason);
    try { conn.ws.close(code, reason); } catch { /* already gone */ }
    // A peer that has stopped reading will never finish a close handshake.
    clearLater(conn.closeTimer);
    conn.closeTimer = later(() => {
      conn.closeTimer = null;
      try { conn.ws.terminate(); } catch { /* gone */ }
    }, 1000);
  }

  // --- outbound ---------------------------------------------------------------
  // Returns false when the connection was dropped, so callers stop writing to it.
  function sendText(conn, text) {
    if (conn.ws.readyState !== WebSocket.OPEN) { drop(conn, 1011, 'not-open'); return false; }
    try {
      conn.ws.send(text);             // a string is always a text frame
    } catch {
      drop(conn, 1011, 'send-failed');
      return false;
    }
    if (conn.ws.bufferedAmount > MAX_BUFFERED_BYTES) { drop(conn, 1013, 'slow-peer'); return false; }
    return true;
  }

  function sendMeta(conn, meta) {
    const frame = JSON.stringify(meta);
    if (Buffer.byteLength(frame, 'utf8') > META_MAX_BYTES) { drop(conn, 1011, 'meta-too-large'); return false; }
    return sendText(conn, frame);
  }

  function sendEnvelope(conn, envelope, { replay = false } = {}) {
    const frame = JSON.stringify(envelope);
    if (Buffer.byteLength(frame, 'utf8') > MAX_FRAME_BYTES) {
      // Only reachable from a hand-edited legacy row: skipped and counted, never
      // truncated into a smaller-but-different message.
      metrics.oversizeSkipped += 1;
      return true;
    }
    if (!sendText(conn, frame)) return false;
    // Only what went out on THIS connection may be acknowledged on it.
    conn.delivered.set(envelope.id, { exp: envelope.exp, at: Date.now(), states: new Set() });
    while (conn.delivered.size > DELIVERED_CAP) {
      conn.delivered.delete(conn.delivered.keys().next().value);
    }
    metrics.delivered += 1;
    if (replay) metrics.replayed += 1;
    return true;
  }

  // --- state refresh ----------------------------------------------------------
  // Called on upgrade, on every delivery, on every inbound message and on a
  // local timer: a revoked or disabled receiver loses its sockets within a
  // heartbeat of the file changing, without a restart or a signal.
  function refreshState() {
    state = loadState(stateFile);
    if (state.reason !== lastReason) {
      log(`[native] receiver state ${lastReason} -> ${state.reason} (${state.receivers.size} enrolled)`);
      lastReason = state.reason;
    }
    if (!conns.size) return;
    for (const conn of [...conns]) {
      if (!state.ok) { drop(conn, 1008, 'state-invalid'); continue; }
      const r = state.receivers.get(conn.receiverId);
      if (!r || !r.enabled || r.digestHex !== conn.digestHex) drop(conn, 1008, 'revoked');
    }
  }

  function authenticate(token) {
    const presented = sha256(token);
    // The sender token is not a receive credential on this route, no matter what
    // a malformed enrollment claims.
    if (forbiddenDigests.some((digest) => sameDigest(presented, digest))) return null;
    if (!state.ok) return null;
    let hit = null;
    // Every enrolled digest is compared; no early exit on the first match.
    for (const r of state.receivers.values()) {
      if (sameDigest(presented, r.digest) && r.enabled) hit = r;
    }
    return hit;
  }

  // --- replay window ----------------------------------------------------------
  function replayWindow(rows, cursor, now) {
    const retained = (Array.isArray(rows) ? rows : []).slice(-REPLAY_CAP);
    let start = 0;
    let cursorRetained = true;
    if (cursor !== null) {
      const i = retained.findIndex((r) => r && r.id === cursor);
      if (i === -1) cursorRetained = false;
      else start = i + 1;
    }
    const out = [];
    for (const row of retained.slice(start)) {
      if (isReplayable(row, now) && canReplay(row)) out.push(toEnvelope(row));
    }
    return { rows: out, cursorRetained };
  }

  // --- upgrade ----------------------------------------------------------------
  // Refusals are fixed status lines with no body: they never echo a header, name
  // a receiver or distinguish "no such credential" from "disabled" from "no
  // enrollment file", so this route cannot be used to enumerate anything.
  function refuse(socket, status, text) {
    metrics.refused += 1;
    try { socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch { /* gone */ }
    try { socket.destroy(); } catch { /* gone */ }
  }

  function onUpgrade(req, socket, head) {
    socket.on('error', () => {});     // a peer vanishing mid-handshake is not an exception

    const url = String(req.url || '');
    const qi = url.indexOf('?');
    if ((qi === -1 ? url : url.slice(0, qi)) !== PATHNAME) return refuse(socket, 404, 'Not Found');
    // No query string on this route at all: a token in a URL is logged by every
    // proxy that ever sees it, so the shape is refused rather than ignored.
    if (qi !== -1) return refuse(socket, 400, 'Bad Request');

    // A browser-style upgrade is not this protocol. Origin and Cookie mean an
    // ambient-authority client, which must never reach a bearer-only route.
    if (rawHeader(req, 'origin').count || rawHeader(req, 'cookie').count) {
      return refuse(socket, 400, 'Bad Request');
    }

    const proto = rawHeader(req, 'sec-websocket-protocol');
    if (proto.count !== 1 || String(proto.value).trim() !== SUBPROTOCOL) return refuse(socket, 400, 'Bad Request');

    const cursorHeader = rawHeader(req, 'x-last-event-id');
    if (cursorHeader.count > 1) return refuse(socket, 400, 'Bad Request');
    let cursor = null;
    if (cursorHeader.count === 1) {
      cursor = String(cursorHeader.value).trim();
      if (!EVENT_ID_RE.test(cursor)) return refuse(socket, 400, 'Bad Request');
    }

    const auth = rawHeader(req, 'authorization');
    if (auth.count !== 1) return refuse(socket, 401, 'Unauthorized');
    const token = bearerToken(auth.value);
    if (!token) return refuse(socket, 401, 'Unauthorized');

    refreshState();
    const receiver = authenticate(token);
    if (!receiver) return refuse(socket, 401, 'Unauthorized');

    if (conns.size >= MAX_CONNS_TOTAL) return refuse(socket, 503, 'Service Unavailable');
    let mine = 0;
    for (const c of conns) if (c.receiverId === receiver.id) mine += 1;
    if (mine >= MAX_CONNS_PER_RECEIVER) return refuse(socket, 503, 'Service Unavailable');

    wss.handleUpgrade(req, socket, head, (ws) => onOpen(ws, receiver, cursor));
  }

  function onOpen(ws, receiver, cursor) {
    const now = Date.now();
    const conn = {
      ws,
      receiverId: receiver.id,
      digestHex: receiver.digestHex,
      delivered: new Map(),
      receiptTimes: [],
      pongTimer: null,
      closeTimer: null,
    };

    // Register and wire up teardown BEFORE the first byte goes out. A send that
    // fails on the very first frame must find a connection drop() can close and
    // deregister — otherwise the socket stays open, unowned and invisible to
    // the caps — and an 'error' raised anywhere during hello or replay must
    // already have a listener, or ws re-throws it as an uncaught exception.
    conns.add(conn);
    metrics.accepted += 1;
    ws.on('close', () => cleanup(conn));
    ws.on('error', () => {
      cleanup(conn);
      try { ws.terminate(); } catch { /* gone */ }
    });
    ws.on('pong', () => clearPong(conn));
    ws.on('message', (data, isBinary) => onMessage(conn, data, isBinary));

    // Registration, snapshot and replay are still ONE synchronous block: node
    // reaches no /send handler between them, so a message can neither slip
    // through the gap between the snapshot and registration nor be delivered
    // twice. ws unshifts any early client bytes back onto the socket rather
    // than parsing them here, so the message listener above cannot fire before
    // this block ends either.
    if (!sendMeta(conn, {
      type: 'hello',
      version: 1,
      serverTime: now,
      heartbeatSeconds: Math.max(1, Math.round(heartbeatMs / 1000)),
    })) return;
    if (!conns.has(conn)) return;
    const replay = replayWindow(history(), cursor, now);
    // The gap marker precedes the window it describes: a client must know its
    // resume point was lost BEFORE it starts reading what it did get.
    if (cursor !== null && !replay.cursorRetained
      && !sendMeta(conn, { type: 'gap', reason: 'cursor-not-retained', serverTime: now })) return;
    let last = null;
    for (const envelope of replay.rows) {
      if (!sendEnvelope(conn, envelope, { replay: true })) return;
      last = envelope.id;
    }
    if (!sendMeta(conn, { type: 'caught-up', cursor: last, serverTime: Date.now() })) return;

    log(`[native] ${receiver.id} connected, replayed ${replay.rows.length} (${conns.size} open)`);
  }

  // --- inbound: receipts and nothing else --------------------------------------
  // A structural violation (binary, non-JSON, unknown key, unknown type/state,
  // a flood) closes the connection: nothing else is a legal message on this
  // protocol. A semantic miss (an id this connection never got, or one that has
  // since expired) is counted and ignored, because that is an ordinary race with
  // expiry and closing on it would make a slow phone unable to stay connected.
  function onMessage(conn, data, isBinary) {
    refreshState();
    if (!conns.has(conn)) return;
    if (isBinary) return drop(conn, 1003, 'binary-frame');

    const raw = data.toString('utf8');
    if (Buffer.byteLength(raw, 'utf8') > MAX_INBOUND_BYTES) return drop(conn, 1009, 'oversize-message');

    const now = Date.now();
    // A SLIDING window: the timestamps of the messages still inside the last
    // minute, pruned from the front. A fixed window resets to zero on a
    // boundary, so a peer that sends its allowance just before the reset and
    // again just after delivers twice the bound in barely a second. Holding the
    // timestamps costs at most RECEIPT_RATE_LIMIT entries per connection, since
    // the (limit+1)th arrival inside the window is what closes it.
    const times = conn.receiptTimes;
    let stale = 0;
    while (stale < times.length && now - times[stale] >= receiptWindowMs) stale += 1;
    if (stale) times.splice(0, stale);
    if (times.length >= RECEIPT_RATE_LIMIT) return drop(conn, 1008, 'receipt-flood');
    times.push(now);

    let msg;
    try { msg = JSON.parse(raw); } catch { return drop(conn, 1008, 'not-json'); }
    if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) return drop(conn, 1008, 'not-an-object');
    const keys = Object.keys(msg);
    if (keys.length !== 3 || !('type' in msg) || !('id' in msg) || !('state' in msg)) {
      return drop(conn, 1008, 'unknown-fields');
    }
    if (msg.type !== 'receipt') return drop(conn, 1008, 'unknown-type');
    if (typeof msg.state !== 'string' || !RECEIPT_STATES.has(msg.state)) return drop(conn, 1008, 'unknown-state');
    if (typeof msg.id !== 'string' || !EVENT_ID_RE.test(msg.id)) return drop(conn, 1008, 'bad-id');

    const rec = conn.delivered.get(msg.id);
    if (!rec || rec.exp <= now) { metrics.receiptsRejected += 1; return; }
    if (rec.states.has(msg.state)) { metrics.receiptsDuplicate += 1; return; }
    rec.states.add(msg.state);
    metrics.receiptsByState[msg.state] += 1;
    // In memory only, and only these four numbers: no title, body, URL, device
    // identifier or address, and nothing written to disk. 'notification-posted'
    // proves the client accepted posting a notification; it never proves the
    // operator saw it.
    receiptLog.push({ id: msg.id, state: msg.state, at: now, latencyMs: now - rec.at });
    while (receiptLog.length > RECEIPTS_RETAINED) receiptLog.shift();
  }

  // --- public surface ----------------------------------------------------------

  // Called synchronously from /send after the history row is registered and
  // BEFORE the awaited VAPID fanout, so a native receiver is never behind Apple
  // and the ordering of history, wire and native lane is one order. It throws
  // nothing: a broken native lane must never cost the iPhone a push.
  function deliver(wire, receiverId = null) {
    try {
      refreshState();
      if (!conns.size) return 0;
      let n = 0;
      for (const conn of [...conns]) if ((!receiverId || conn.receiverId === receiverId) && sendEnvelope(conn, wire)) n += 1;
      return n;
    } catch {
      // Fixed text and a running count, never the exception's message: an error
      // raised while serialising or writing an envelope can carry a fragment of
      // that envelope, and nothing derived from a payload is logged here.
      metrics.deliveryErrors += 1;
      log(`[native] delivery failed (${metrics.deliveryErrors} total)`);
      return 0;
    }
  }

  // ADMIN diagnostic: bounded counters and a small sample, guarded by exactly
  // one X-Token header holding the send token. A receive credential cannot read
  // it, there is no query-string form, and it returns no token, digest, address
  // or message text — it is not a key-management API.
  function diagnostics() {
    refreshState();
    return {
      ok: true,
      enabled: state.ok && state.receivers.size > 0,
      stateStatus: state.ok ? state.reason : `invalid:${state.reason}`,
      receivers: state.ok ? state.receivers.size : 0,
      connections: conns.size,
      limits: {
        connectionsTotal: MAX_CONNS_TOTAL,
        connectionsPerReceiver: MAX_CONNS_PER_RECEIVER,
        receiptsRetained: RECEIPTS_RETAINED,
        receiptsPerMinute: RECEIPT_RATE_LIMIT,
      },
      metrics: { ...metrics, receiptsRetained: receiptLog.length },
      sample: receiptLog.slice(-RECEIPT_SAMPLE),
    };
  }

  function receipts(req, res) {
    const tok = rawHeader(req, 'x-token');
    if (tok.count !== 1 || !sameDigest(sha256(tok.value), sendTokenDigest)) {
      return res.status(401).json({ error: 'bad token' });
    }
    return res.json(diagnostics());
  }

  // This accessor has no HTTP authority of its own. Only the independently
  // authenticated dashboard calls it; the older sender diagnostic remains
  // unchanged and never acquires roster or management permissions.
  function dashboardSnapshot() {
    const snapshot = diagnostics();
    const roster = state.ok ? [...state.receivers.values()].map((receiver) => ({
      id: `native:${receiver.id}`, kind: 'native', label: 'Native receiver',
      enabled: receiver.enabled, provider: 'Tor WebSocket', createdAt: null,
      lastRegisteredAt: null, expirationTime: null, lastDelivery: null,
      connections: [...conns].filter((conn) => conn.receiverId === receiver.id).length,
      details: { transport: 'native-websocket', receiverId: receiver.id, protocol: SUBPROTOCOL,
        replay: 'Retained non-silent notifications only' },
    })) : [];
    return { ...snapshot, enabled: roster.some((receiver) => receiver.enabled), roster };
  }

  const heartbeat = setInterval(() => {
    for (const conn of [...conns]) {
      if (conn.pongTimer) continue;               // still owed a pong from last round
      try { conn.ws.ping(); } catch { drop(conn, 1011, 'ping-failed'); continue; }
      conn.pongTimer = later(() => {
        conn.pongTimer = null;
        if (!conns.delete(conn)) return;
        note('pong-timeout');
        try { conn.ws.terminate(); } catch { /* gone */ }
      }, pongGraceMs);
    }
  }, heartbeatMs);
  if (heartbeat.unref) heartbeat.unref();

  const poll = setInterval(refreshState, statePollMs);
  if (poll.unref) poll.unref();

  function close() {
    clearInterval(heartbeat);
    clearInterval(poll);
    for (const t of timers) clearTimeout(t);
    timers.clear();
    server.removeListener('upgrade', onUpgrade);
    for (const conn of [...conns]) {
      cleanup(conn);
      try { conn.ws.terminate(); } catch { /* gone */ }
    }
    try { wss.close(); } catch { /* already closed */ }
  }

  server.on('upgrade', onUpgrade);
  server.on('close', close);

  return { deliver, receipts, dashboardSnapshot, close, stateFile, _metrics: metrics, _conns: conns, _timers: timers };
}

module.exports = {
  attachNative,
  // Exported for the release contract and the tests; not a runtime surface.
  PATHNAME,
  SUBPROTOCOL,
  STATE_FILE,
  LIMITS: Object.freeze({
    stateBytes: STATE_MAX_BYTES,
    receivers: MAX_RECEIVERS,
    connectionsTotal: MAX_CONNS_TOTAL,
    connectionsPerReceiver: MAX_CONNS_PER_RECEIVER,
    bufferedBytes: MAX_BUFFERED_BYTES,
    inboundBytes: MAX_INBOUND_BYTES,
    frameBytes: MAX_FRAME_BYTES,
    metaBytes: META_MAX_BYTES,
    replay: REPLAY_CAP,
    deliveredPerConnection: DELIVERED_CAP,
    receiptsPerMinute: RECEIPT_RATE_LIMIT,
    receiptsRetained: RECEIPTS_RETAINED,
    heartbeatMs: HEARTBEAT_MS,
    pongGraceMs: PONG_GRACE_MS,
    statePollMs: STATE_POLL_MS,
  }),
  // Pure helpers the tests exercise directly.
  loadState,
  isReplayable,
  looksSensitive,
};
