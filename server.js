'use strict';
// 88ACADEMY - FPV NEXUS flight simulator server.
// One small Node file, no dependencies. It serves the game from ./public and keeps the shared data
// (groups, accounts, tracks, progress, live flights) in one JSON file on the Render Disk (DATA_DIR).
//
// Who may do what (build 664):
//  - the manager: signs in with ADMIN_USERNAME / ADMIN_PASSWORD and gets a signed token (one day); he reads and writes everything.
//  - a student (or an instructor / manager account): his password is checked here (the hash never leaves the server) and he gets a signed
//    student token, tied to his username, his password and his account; it ends when the manager kicks him, resets his password or removes him.
//    With it he reads his own account, progress and history, the published tracks, the groups and the assignments, and he writes only his
//    own three records (players / hist / live, kept under "p_" + his username), cleaned and size-limited. An instructor or a manager account
//    also reads the students of his own groups (all groups with that permission).
//  - nobody signed in: the look of the game (cfg, themes) and the salt to sign in with, nothing else.
//  - from a phone or a tablet only the manager; students' requests from one are refused.
// Passwords: the server keeps an HMAC (with its secret) of the hash the browser computes, never the hash itself, so a copy of the data or of
// an export cannot be used to sign in. Wrong passwords are limited per address, per username and (for the manager) for everyone together.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const PORT = Number(process.env.PORT) || 3000;
const PROD = process.env.NODE_ENV === 'production';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'nexus.json');
const PUBLIC = path.join(__dirname, 'public');
const ADMIN_USER = (process.env.ADMIN_USERNAME || (PROD ? '' : 'admin')).trim();
const ADMIN_PASS = process.env.ADMIN_PASSWORD || (PROD ? '' : 'admin1234');
if (!ADMIN_USER || !ADMIN_PASS) { console.error('ADMIN_USERNAME and ADMIN_PASSWORD must be set.'); process.exit(1); }
const TOKEN_DAYS = 1;                         // a manager sign-in is good for one day at most
const STU_HOURS = 12;                         // a student sign-in: one school day (the game renews it while he plays)
const MAX_BODY = 6 * 1024 * 1024;             // the manager (imports, big track lists)
const MAX_BODY_STU = 2 * 1024 * 1024;         // anyone else
const SEG = /^[A-Za-z0-9_\-.~:@+]{1,80}$/;

// ---------- storage ----------
fs.mkdirSync(DATA_DIR, { recursive: true });
const docs = new Map();                       // 'collection/id' -> object
let secret = null;
try {
  const d = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  Object.keys(d.docs || {}).forEach((p) => docs.set(p, d.docs[p]));
  secret = d.secret || null;
} catch (e) { /* first run */ }
if (!secret) { secret = crypto.randomBytes(32).toString('hex'); }
let dirty = true, saveTimer = null;
function flush() {
  if (!dirty) return;
  dirty = false;
  const o = { secret, docs: {} };
  docs.forEach((v, p) => { if (!p.startsWith('live/')) o.docs[p] = v; });       // live positions are not worth keeping
  const tmp = DATA_FILE + '.tmp';
  try { fs.writeFileSync(tmp, JSON.stringify(o)); fs.renameSync(tmp, DATA_FILE); } catch (e) { console.error('save failed', e.message); dirty = true; }
}
function touch() { dirty = true; if (!saveTimer) saveTimer = setTimeout(() => { saveTimer = null; flush(); }, 1500); }
process.on('SIGTERM', () => { flush(); process.exit(0); });
process.on('SIGINT', () => { flush(); process.exit(0); });
setInterval(flush, 30000).unref();

// ---------- passwords: only an HMAC of the browser's hash is kept ----------
const hmacH = (h) => crypto.createHmac('sha256', secret).update('cred:' + String(h)).digest('hex');
function credStore(d) { return d && typeof d === 'object' && typeof d.h === 'string' ? { salt: String(d.salt || ''), hh: hmacH(d.h) } : d; }   // {salt, h} as the game writes it -> {salt, hh}
function eq(a, b) { const x = crypto.createHash('sha256').update(String(a)).digest(), y = crypto.createHash('sha256').update(String(b)).digest(); return crypto.timingSafeEqual(x, y); }
function credOk(c, h) {
  if (!c || typeof h !== 'string' || h.length < 8 || h.length > 200) return false;
  if (typeof c.hh === 'string') return eq(c.hh, hmacH(h));
  return typeof c.h === 'string' && eq(c.h, h);                                   // (a record from before build 664, until it is converted)
}
let credsOld = 0; docs.forEach((v, p) => { if (p.startsWith('creds/') && v && typeof v.h === 'string') credsOld++; });   // records from before build 664: converted below, once the backups are set up (a copy of them is kept first)

// ---------- automatic backups (every change of people or groups can be undone) ----------
const BK_DIR = path.join(DATA_DIR, 'backups');
const BK_KEEP = { auto: 40, start: 10, del: 80, import: 20, restore: 20, precred: 3 };
let lastBk = 0, lastDel = 0;
function snapshot(reason) {
  try {
    fs.mkdirSync(BK_DIR, { recursive: true });
    const o = { at: Date.now(), reason, docs: {} };
    docs.forEach((v, p) => { if (!p.startsWith('live/')) o.docs[p] = v; });
    if (!Object.keys(o.docs).length) return;                           // never keep an empty snapshot
    const name = new Date().toISOString().replace(/[:.]/g, '-').replace('Z', '') + '-' + reason + '.json';
    fs.writeFileSync(path.join(BK_DIR, name), JSON.stringify(o));
    const all = fs.readdirSync(BK_DIR).filter((n) => n.endsWith('-' + reason + '.json')).sort();
    all.slice(0, Math.max(0, all.length - (BK_KEEP[reason] || 20))).forEach((n) => { try { fs.unlinkSync(path.join(BK_DIR, n)); } catch (e) { /* ignore */ } });
    lastBk = Date.now();
  } catch (e) { console.error('backup failed', e.message); }
}
function bkList() {
  try { return fs.readdirSync(BK_DIR).filter((n) => /^[0-9T\-]+-[a-z]+\.json$/.test(n)).sort().reverse(); } catch (e) { return []; }
}
function bkInfo(name) {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(BK_DIR, name), 'utf8')), ks = Object.keys(d.docs || {});
    return { name, at: d.at || 0, reason: d.reason || '', accounts: ks.filter((k) => k.startsWith('accounts/')).length, groups: ks.filter((k) => k.startsWith('groups/')).length };
  } catch (e) { return null; }
}
if (credsOld) {                               // build 664: the password records become HMACs; the data as it was is kept in a backup first (one way only)
  snapshot('precred');
  docs.forEach((v, p) => { if (p.startsWith('creds/') && v && typeof v.h === 'string') docs.set(p, credStore(v)); });
  console.log('converted ' + credsOld + ' password records'); dirty = true; flush();
}
setTimeout(() => snapshot('start'), 5000).unref();
let bkSeen = '';
setInterval(() => { const sig = String(docs.size) + ':' + JSON.stringify(Array.from(docs.keys()).filter((k) => /^(accounts|groups)\//.test(k)).sort()); if (sig !== bkSeen && Date.now() - lastBk > 20 * 60000) { bkSeen = sig; snapshot('auto'); } }, 10 * 60000).unref();

// ---------- sign-in: signed tokens ----------
const b64 = (b) => Buffer.from(b).toString('base64url');
const sign = (s) => crypto.createHmac('sha256', secret).update(s).digest('base64url');
const makeToken = (o) => { const body = b64(JSON.stringify(o)); return body + '.' + sign(body); };
function readToken(t) {                       // the token's contents if its signature is right and it has not run out
  const s = String(t || ''); if (!s || s.length > 1200) return null;
  const [body, sig] = s.split('.'); if (!body || !sig) return null;
  const want = sign(body), a = Buffer.from(sig), b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try { const o = JSON.parse(Buffer.from(body, 'base64url').toString()); return o && typeof o === 'object' && Number(o.exp) > Date.now() ? o : null; } catch (e) { return null; }
}
const adminToken = () => makeToken({ r: 'admin', exp: Date.now() + TOKEN_DAYS * 864e5 });
function isAdmin(req, qtok) {
  const m = /^Bearer (.+)$/.exec(String(req.headers.authorization || '')); const o = readToken(m ? m[1] : (qtok || ''));   // an EventSource cannot send headers, so the stream takes the token in the query
  return !!(o && o.r === 'admin');                                                 // only a manager token: a student token is signed by the same secret
}
const fpCache = new WeakMap();
function credFp(c) { if (!c || typeof c !== 'object') return ''; let f = fpCache.get(c); if (!f) { f = crypto.createHash('sha256').update('fp:' + String(c.hh || c.h || '') + ':' + String(c.salt || '')).digest('base64url').slice(0, 16); fpCache.set(c, f); } return f; }
function stuToken(un) { const a = docs.get('accounts/' + un) || {}; return makeToken({ r: 'stu', un, k: Number(a.kick) || 0, c: credFp(docs.get('creds/' + un)), exp: Date.now() + STU_HOURS * 36e5 }); }
function stuOk(o) {                            // a student token that is still his: the account is there, he was not kicked, his password did not change
  if (!o || o.r !== 'stu' || typeof o.un !== 'string' || !SEG.test(o.un) || !(Number(o.exp) > Date.now())) return null;
  const a = docs.get('accounts/' + o.un), c = docs.get('creds/' + o.un);
  if (!a || !c || (Number(a.kick) || 0) !== (Number(o.k) || 0) || credFp(c) !== o.c) return null;
  return a;
}
function whoOf(admin, o) {                     // who is asking: the manager, a signed-in student (staff = an instructor / manager account), or nobody
  if (admin) return { admin: true };
  const a = stuOk(o);
  if (!a) return { admin: false, own: o && o.r === 'stu' && typeof o.un === 'string' ? o.un : '' };   // own: whose account he may still see change (kicked, removed)
  const staff = a.role === 'manager' || a.role === 'instructor' ? { all: !!(a.perms && a.perms.allgroups), groups: Array.isArray(a.groups) ? a.groups.map(String) : [] } : null;
  return { admin: false, un: o.un, own: o.un, staff, mustPw: !!a.mustPw };
}
const fails = new Map();                      // key -> [timestamps] of failed sign-ins
function limited(k, max) { const now = Date.now(), l = (fails.get(k) || []).filter((t) => now - t < 15 * 60000); fails.set(k, l); return l.length >= max; }
function failed(k) { const l = fails.get(k) || []; l.push(Date.now()); fails.set(k, l); }
setInterval(() => { const now = Date.now(); fails.forEach((l, k) => { if (!l.some((t) => now - t < 15 * 60000)) fails.delete(k); }); }, 600000).unref();
const fakeSalt = (un) => crypto.createHmac('sha256', secret).update('salt:' + un).digest('hex').slice(0, 14);   // an unknown username gets a salt too: the answer does not tell who exists

// ---------- phones ----------
// FPV NEXUS is played on a computer: from a phone or a tablet only the manager signs in (the game shows the notice there, and on /admin the
// manager's sign-in). The server backs that up: a student's sign-in, his password change, his own record and his own writes are refused from
// a phone or a tablet. A phone asking for the desktop site looks like a computer here; the game itself catches that one.
const PHONE_UA = /Android|iPhone|iPad|iPod|Mobile|Silk|Kindle|BlackBerry|Opera Mini|IEMobile|webOS|Windows Phone/i;
function isPhone(req) { const h = req.headers; return PHONE_UA.test(String(h['user-agent'] || '')) || h['sec-ch-ua-mobile'] === '?1' || /android|ios/i.test(String(h['sec-ch-ua-platform'] || '')); }

// ---------- rules ----------
const segs = (p) => String(p || '').split('/');
function validPath(p, wantDoc) { const s = segs(p); return s.length === (wantDoc ? 2 : 1) && s.every((x) => SEG.test(x) && !/^\.+$/.test(x)); }
const OPEN = new Set(['cfg', 'themes']);                    // the look of the game: also before signing in
const MEMBER = new Set(['groups', 'assign', 'watch']);      // anyone signed in
const KNOWN = new Set(['cfg', 'themes', 'groups', 'assign', 'watch', 'tracks', 'accounts', 'players', 'hist', 'live', 'creds', 'me']);
const SELF = { players: 64 * 1024, hist: 1536 * 1024, live: 4 * 1024 };   // a student's own records and how big each may get
const gidOf = (un) => { const a = docs.get('accounts/' + un); return a && a.gid ? String(a.gid) : ''; };
const staffSees = (w, gid) => !!(w.staff && (w.staff.all || (gid && w.staff.groups.includes(gid))));
function canRead(w, col, id, data) {
  if (w.admin) return true;
  if (OPEN.has(col) || col === 'creds') return true;                               // creds: its salt only (view)
  if (col === 'accounts' && w.own && id === w.own) return true;                    // his own account, also to see that he was kicked or removed
  if (!w.un) return false;
  if (MEMBER.has(col)) return true;
  if (col === 'tracks') return id === 'main';
  if (col === 'accounts') return !!data && !data.role && staffSees(w, data.gid ? String(data.gid) : '');
  if (col === 'players' || col === 'hist') return !!data && (data.un === w.un || staffSees(w, gidOf(String(data.un || ''))));
  return false;                                                                    // live, me, anything else: the manager only
}
const NEUT = { '<': '‹', '>': '›', '"': '״', "'": '’', '`': 'ˋ' };
function clean(v, depth) {                     // what a student writes, made harmless: no markup characters, no huge strings, plain JSON only
  if (typeof v === 'string') return v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/[<>"'`]/g, (c) => NEUT[c]).slice(0, 600);
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  if (typeof v === 'boolean' || v === null) return v;
  if ((depth || 0) > 7) return null;
  if (Array.isArray(v)) return v.slice(0, 1200).map((x) => clean(x, (depth || 0) + 1));
  if (typeof v === 'object') { const o = {}; Object.keys(v).slice(0, 300).forEach((k) => { if (k === '__proto__' || k === 'constructor' || k === 'prototype') return; o[clean(k, 9).slice(0, 60)] = clean(v[k], (depth || 0) + 1); }); return o; }
  return null;
}
function view(col, data, w) {
  if (data == null) return null;
  if (col === 'creds' && !w.admin) return { salt: data.salt };
  if (SELF[col]) return clean(data);                                               // also an old record written before the cleaning
  return data;
}
const wrote = new Map();                      // username -> [timestamps] of his writes (a flood is refused)
function writeFlood(un) { const now = Date.now(), l = (wrote.get(un) || []).filter((t) => now - t < 10000); l.push(now); wrote.set(un, l); return l.length > 80; }
setInterval(() => { const now = Date.now(); wrote.forEach((l, k) => { if (!l.some((t) => now - t < 10000)) wrote.delete(k); }); }, 60000).unref();

// ---------- live updates (server-sent events) ----------
const clients = new Map();                    // sid -> { res, admin, tok, subs:Set, ip }
function canSeeGone(w, col, id) {             // who hears that a record was removed
  return w.admin || OPEN.has(col) || (col === 'accounts' && w.own === id) || (!!w.un && (MEMBER.has(col) || (col === 'tracks' && id === 'main') || (!!SELF[col] && id === 'p_' + w.un)));
}
function broadcast(p, data) {
  const [col, id] = segs(p);
  clients.forEach((c) => {
    if (!(c.subs.has(p) || c.subs.has(col))) return;
    const w = whoOf(c.admin && isAdminTok(c.atok), c.tok);                          // asked again for every change: a kick, a removal or a new password ends what he hears
    if (!(data != null ? canRead(w, col, id, data) : canSeeGone(w, col, id))) return;
    c.res.write('data: ' + JSON.stringify({ p, d: view(col, data, w) }) + '\n\n');
  });
}
function isAdminTok(t) { const o = readToken(t); return !!(o && o.r === 'admin'); }
setInterval(() => clients.forEach((c) => c.res.write(': ping\n\n')), 25000).unref();

// ---------- http ----------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4', '.wav': 'audio/wav' };
const AUDIO = new Set(['.mp3', '.ogg', '.m4a', '.wav']);
const HEAD = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' };
function json(res, code, o) { const b = JSON.stringify(o); res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, HEAD)); res.end(b); }
function body(req, max) {
  return new Promise((resolve, reject) => {
    const parts = []; let n = 0, over = false;
    req.on('data', (c) => { n += c.length; if (n > max) { if (!over) { over = true; parts.length = 0; reject(new Error('too large')); } if (n > max * 4) req.destroy(); } else parts.push(c); });   // too big: refused with 413 (the rest is read and dropped; far too big: cut)
    req.on('end', () => { try { resolve(parts.length ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {}); } catch (e) { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
}
const cache = new Map();                      // file -> { mtime, raw, gz }
function sendFile(req, res, file) {
  let st; try { st = fs.statSync(file); if (!st.isFile()) throw new Error('x'); } catch (e) { res.writeHead(404, HEAD); return res.end('Not found'); }
  if (AUDIO.has(path.extname(file))) {                                 // music: not compressed, with byte ranges so browsers can start playing and seek
    const size = st.size, type = TYPES[path.extname(file)], m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
    const h = Object.assign({ 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=86400' }, HEAD);
    let a = 0, b = size - 1, code = 200;
    if (m && (m[1] || m[2])) { if (m[1]) { a = Number(m[1]); if (m[2]) b = Math.min(Number(m[2]), size - 1); } else { a = Math.max(0, size - Number(m[2])); } if (a > b || a >= size) { res.writeHead(416, Object.assign({ 'Content-Range': 'bytes */' + size }, HEAD)); return res.end(); } code = 206; h['Content-Range'] = 'bytes ' + a + '-' + b + '/' + size; }
    h['Content-Length'] = b - a + 1; res.writeHead(code, h);
    if (req.method === 'HEAD') return res.end();
    return fs.createReadStream(file, { start: a, end: b }).on('error', () => res.destroy()).pipe(res);
  }
  let c = cache.get(file);
  if (!c || c.mtime !== st.mtimeMs) { const raw = fs.readFileSync(file); c = { mtime: st.mtimeMs, raw, gz: zlib.gzipSync(raw, { level: 6 }) }; cache.set(file, c); }
  const gz = /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
  const h = Object.assign({ 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache', Vary: 'Accept-Encoding' }, HEAD);
  if (gz) h['Content-Encoding'] = 'gzip';
  res.writeHead(200, h); res.end(gz ? c.gz : c.raw);
}
const ipOf = (req) => { const h = req.headers, cf = String(h['cf-connecting-ip'] || h['true-client-ip'] || '').trim(); return cf || String(h['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(); };   // the address Cloudflare saw (in front of Render; a client cannot set it). X-Forwarded-For only without it: Render passes on whatever the client wrote there

async function api(req, res, url) {
  const p = url.pathname, q = url.searchParams, admin = isAdmin(req, p === '/api/stream' ? q.get('t') : '');
  const tok = readToken(p === '/api/stream' ? q.get('s') : req.headers['x-nx-stu']), w = whoOf(admin, tok);
  const phone = !admin && isPhone(req), max = admin ? MAX_BODY : MAX_BODY_STU;      // phone = a phone or a tablet that is not the manager
  if (p === '/api/health') return json(res, 200, { ok: true, docs: docs.size });
  if (p === '/api/admin/login' && req.method === 'POST') {
    const ip = ipOf(req); if (limited('a:' + ip, 8) || limited('a:*', 40)) return json(res, 429, { error: 'נסיונות רבים מדי. נסה שוב בעוד כמה דקות' });   // per address, and 40 wrong tries in 15 minutes from all addresses together
    const b = await body(req, 4096);
    if (eq(b.u || '', ADMIN_USER) && eq(b.p || '', ADMIN_PASS)) return json(res, 200, { token: adminToken() });
    failed('a:' + ip); failed('a:*'); return json(res, 401, { error: 'שם משתמש או סיסמה שגויים' });
  }
  if (p === '/api/admin/me') return json(res, 200, { admin });
  if (p === '/api/admin/backups' && req.method === 'GET') {          // list of the server's automatic backups (admin only)
    if (!admin) return json(res, 403, { error: 'forbidden' });
    return json(res, 200, { list: bkList().slice(0, 60).map(bkInfo).filter(Boolean) });
  }
  if (p === '/api/admin/restore' && req.method === 'POST') {         // bring back what is missing now (accounts, groups...) from a backup; nothing existing is overwritten
    if (!admin) return json(res, 403, { error: 'forbidden' });
    const b = await body(req, 4096), name = String(b.name || '');
    if (!/^[0-9T\-]+-[a-z]+\.json$/.test(name) || !bkList().includes(name)) return json(res, 404, { error: 'not found' });
    let d; try { d = JSON.parse(fs.readFileSync(path.join(BK_DIR, name), 'utf8')); } catch (e) { return json(res, 500, { error: 'unreadable' }); }
    snapshot('restore');
    const back = []; Object.keys(d.docs || {}).forEach((k) => { if (validPath(k, true) && !k.startsWith('live/') && !k.startsWith('_') && !docs.has(k) && k !== 'tracks/main' && d.docs[k] && typeof d.docs[k] === 'object') { const v = k.startsWith('creds/') ? credStore(d.docs[k]) : d.docs[k]; docs.set(k, v); broadcast(k, v); back.push(k); } });
    touch(); flush(); return json(res, 200, { restored: back.length, accounts: back.filter((k) => k.startsWith('accounts/')).length, groups: back.filter((k) => k.startsWith('groups/')).length });
  }
  if (p === '/api/admin/import' && req.method === 'POST') {            // load an export of the old data (admin only)
    if (!admin) return json(res, 403, { error: 'forbidden' });
    snapshot('import');
    const b = await body(req, max); const list = Array.isArray(b.docs) ? b.docs : [];
    let n = 0;
    const onlyMissing = q.get('mode') === 'missing';                  // keep what already exists (tracks count as missing when their list is empty)
    list.forEach((d) => {
      if (d && typeof d.path === 'string' && validPath(d.path, true) && d.data && typeof d.data === 'object' && !segs(d.path)[0].startsWith('_')) {
        const cur = docs.get(d.path);
        if (onlyMissing && cur && !(d.path === 'tracks/main' && !(Array.isArray(cur.list) && cur.list.length))) return;
        docs.set(d.path, d.path.startsWith('creds/') ? credStore(d.data) : d.data); n++;
      }
    });
    touch(); flush(); return json(res, 200, { imported: n });
  }
  if (p === '/api/db/check' && req.method === 'POST') {              // password check: the hash never leaves the server; a right password gets a student token
    if (phone) return json(res, 403, { ok: false, phone: true });   // a student does not sign in from a phone
    const ip = ipOf(req), b = await body(req, 4096), un = String(b.un || '').slice(0, 40), ku = 's:' + ip + ':' + un;
    if (limited(ku, 10) || limited('s:' + ip, 80) || limited('u:' + un, 30)) return json(res, 429, { ok: false });   // per student name and address (10), a whole school network (80), and one username from all addresses together (30)
    const c = SEG.test(un) ? docs.get('creds/' + un) : null;
    const ok = !!(c && docs.get('accounts/' + un) && credOk(c, b.h));
    if (!ok) { failed(ku); failed('s:' + ip); failed('u:' + un); return json(res, 200, { ok: false }); }
    return json(res, 200, { ok: true, token: stuToken(un) });
  }
  if (p === '/api/db/changepw' && req.method === 'POST') {           // a student replaces the temporary password: proves the old one, sets the new one and clears the "must change" flag
    if (phone) return json(res, 403, { ok: false, phone: true });
    const ip = ipOf(req), b = await body(req, 4096), un = String(b.un || '').slice(0, 40), ku = 's:' + ip + ':' + un;
    if (limited(ku, 10) || limited('s:' + ip, 80) || limited('u:' + un, 30)) return json(res, 429, { ok: false });
    const c = SEG.test(un) ? docs.get('creds/' + un) : null;
    if (!(c && credOk(c, b.h))) { failed(ku); failed('s:' + ip); failed('u:' + un); return json(res, 403, { ok: false }); }
    if (typeof b.salt !== 'string' || typeof b.nh !== 'string' || b.salt.length < 6 || b.salt.length > 60 || b.nh.length < 20 || b.nh.length > 200 || credOk(c, b.nh)) return json(res, 400, { ok: false });
    const next = { salt: b.salt, hh: hmacH(b.nh) }; docs.set('creds/' + un, next); broadcast('creds/' + un, next);
    const ac = docs.get('accounts/' + un); if (ac && ac.mustPw) { const na = Object.assign({}, ac); delete na.mustPw; docs.set('accounts/' + un, na); broadcast('accounts/' + un, na); }
    touch(); return json(res, 200, { ok: true, token: docs.get('accounts/' + un) ? stuToken(un) : '' });   // his token follows his new password
  }
  if (p === '/api/db/me' && req.method === 'POST') {                 // a student's own record (his drone settings), kept by his username: the same on every computer he signs in on. Only his password reads or writes it
    if (phone) return json(res, 403, { ok: false, phone: true });
    const ip = ipOf(req), b = await body(req, 512 * 1024), un = String(b.un || '').slice(0, 40), ku = 's:' + ip + ':' + un;
    if (!SEG.test(un) || /^\.+$/.test(un)) return json(res, 400, { ok: false });
    if (limited(ku, 10) || limited('s:' + ip, 80) || limited('u:' + un, 30)) return json(res, 429, { ok: false });
    const c = docs.get('creds/' + un);
    if (!credOk(c, b.h)) { failed(ku); failed('s:' + ip); failed('u:' + un); return json(res, 403, { ok: false }); }
    const key = 'me/' + un, cur = docs.get(key) || {};
    if (b.op === 'set') {
      const d = b.data; if (!d || typeof d !== 'object' || Array.isArray(d)) return json(res, 400, { ok: false });
      const next = Object.assign({}, cur, clean(d));
      if (JSON.stringify(next).length > 256 * 1024) return json(res, 413, { ok: false });
      docs.set(key, next); touch(); return json(res, 200, { ok: true });
    }
    return json(res, 200, { ok: true, data: clean(cur) });
  }
  if (p === '/api/db/doc') {
    if (!validPath(q.get('p'), true)) return json(res, 400, { error: 'bad path' });
    const path_ = q.get('p'), [col, id] = segs(path_);
    if (req.method === 'GET') {
      const d = docs.get(path_);
      if (col === 'creds' && !admin && d === undefined) return json(res, 200, { exists: true, data: { salt: fakeSalt(id) } });   // the same answer whether the username exists or not
      if (d === undefined) return KNOWN.has(col) && (w.admin || w.un || OPEN.has(col) || (col === 'accounts' && w.own === id)) ? json(res, 200, { exists: false, data: null }) : json(res, 403, { error: 'forbidden' });
      if (!canRead(w, col, id, d)) return json(res, 403, { error: 'forbidden' });
      return json(res, 200, { exists: true, data: view(col, d, w) });
    }
    if (admin) {                                                       // the manager writes anything
      if (req.method === 'PUT') {
        const b = await body(req, max); if (!b.data || typeof b.data !== 'object' || Array.isArray(b.data)) return json(res, 400, { error: 'bad data' });
        if (path_ === 'tracks/main') {                                 // never replace published tracks with an empty list by mistake
          const cur = docs.get('tracks/main'), nl = Array.isArray(b.data.list) ? b.data.list.length : 0;
          if (cur && Array.isArray(cur.list) && cur.list.length && !nl && !b.force) return json(res, 409, { error: 'empty-tracks' });
        }
        let next = b.merge ? Object.assign({}, docs.get(path_) || {}, b.data) : b.data;
        if (col === 'creds') next = credStore(next);
        docs.set(path_, next); touch(); broadcast(path_, next); return json(res, 200, { ok: true });
      }
      if (req.method === 'DELETE') { if (/^(accounts|groups|creds|themes)$/.test(col) && Date.now() - lastDel > 20000) { lastDel = Date.now(); snapshot('del'); } docs.delete(path_); if (col === 'creds') docs.delete('me/' + id); touch(); broadcast(path_, null); return json(res, 200, { ok: true }); }
      return json(res, 405, { error: 'method' });
    }
    // a student writes only his own records: players / hist / live under "p_" + his username, cleaned and size-limited
    if (phone) return json(res, 403, { error: 'phone' });
    if (!w.un || !SELF[col] || id !== 'p_' + w.un || req.method !== 'PUT') return json(res, 403, { error: 'forbidden' });
    if (w.mustPw) return json(res, 403, { error: 'mustpw' });          // a temporary password must be replaced first
    if (writeFlood(w.un)) return json(res, 429, { error: 'slow down' });
    const b = await body(req, max); if (!b.data || typeof b.data !== 'object' || Array.isArray(b.data)) return json(res, 400, { error: 'bad data' });
    const next = clean(b.merge ? Object.assign({}, docs.get(path_) || {}, b.data) : b.data); next.un = w.un;
    if (JSON.stringify(next).length > SELF[col]) return json(res, 413, { error: 'too large' });
    docs.set(path_, next); touch(); broadcast(path_, next); return json(res, 200, { ok: true });
  }
  if (p === '/api/db/col' && req.method === 'GET') {
    const col = q.get('p'); if (!validPath(col, false)) return json(res, 400, { error: 'bad path' });
    if (!w.admin && (!KNOWN.has(col) || col === 'creds' || col === 'live' || col === 'me' || (!w.un && !OPEN.has(col)))) return json(res, 403, { error: 'forbidden' });
    const out = []; docs.forEach((v, k) => { if (k.startsWith(col + '/')) { const id = k.slice(col.length + 1); if (canRead(w, col, id, v)) out.push({ id, data: view(col, v, w) }); } });
    out.sort((a, b) => (a.id < b.id ? -1 : 1)); return json(res, 200, { docs: out });
  }
  if (p === '/api/stream' && req.method === 'GET') {
    const sid = String(q.get('sid') || ''); if (!SEG.test(sid)) return json(res, 400, { error: 'bad sid' });
    const ip = ipOf(req); let mine = 0; clients.forEach((c) => { if (c.ip === ip) mine++; });
    if ((mine >= 120 || clients.size >= 4000) && !clients.has(sid)) return json(res, 429, { error: 'too many' });   // a flood of streams from one address is refused
    res.writeHead(200, Object.assign({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' }, HEAD));
    res.write('retry: 2000\n\n');
    const old = clients.get(sid); const subs = old ? old.subs : new Set();
    if (old && old.res !== res) { try { old.res.end(); } catch (e) { /* ignore */ } }
    clients.set(sid, { res, admin, atok: admin ? q.get('t') : '', tok, subs, ip });
    req.on('close', () => { const c = clients.get(sid); if (c && c.res === res) clients.delete(sid); });
    return;
  }
  if (p === '/api/stream/sub' && req.method === 'POST') {
    const b = await body(req, 64 * 1024), c = clients.get(String(b.sid || ''));
    if (!c) return json(res, 410, { error: 'no stream' });
    c.subs.clear(); (Array.isArray(b.paths) ? b.paths : []).slice(0, 200).forEach((x) => { if (typeof x === 'string' && (validPath(x, true) || validPath(x, false))) c.subs.add(x); });
    return json(res, 200, { ok: true });
  }
  return json(res, 404, { error: 'not found' });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/api/')) {
    api(req, res, url).catch((e) => { if (!res.headersSent) json(res, e && e.message === 'too large' ? 413 : 400, { error: String(e && e.message || 'error') }); });
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, HEAD); return res.end(); }
  const map = { '/': 'index.html', '/index.html': 'index.html', '/admin': 'index.html', '/admin/': 'index.html', '/import': 'import.html' };   // /admin is the same page: the game shows the manager sign-in there
  const mm = /^\/music\/([A-Za-z0-9_\-.]{1,80})$/.exec(url.pathname);            // the music files (public/music), nothing else is served from disk
  if (mm && !/^\.+$/.test(mm[1]) && AUDIO.has(path.extname(mm[1]))) return sendFile(req, res, path.join(PUBLIC, 'music', mm[1]));
  const f = map[url.pathname];
  if (!f) { res.writeHead(404, HEAD); return res.end('Not found'); }
  sendFile(req, res, path.join(PUBLIC, f));
});
server.keepAliveTimeout = 65000;
server.listen(PORT, () => console.log('FPV NEXUS on port ' + PORT + (PROD ? '' : ' (dev: ' + ADMIN_USER + ' / ' + ADMIN_PASS + ')')));
