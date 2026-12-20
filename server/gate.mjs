// eCloset gate: name + 4-digit PIN login in front of the wardrobe app.
// Starts the Python app on 127.0.0.1 (never exposed itself), proxies signed-in requests to it,
// and makes a nightly backup. Node, no dependencies. Tailscale Funnel publishes this gate over HTTPS.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PUBLIC = path.join(HERE, 'public');
const env = process.env;

const DATA = path.resolve(env.ECLOSET_DATA || 'C:/homelab/ecloset-data');
const STATE = path.resolve(env.ECLOSET_STATE || path.join(path.dirname(DATA), 'ecloset-gate'));
const ORIGIN = new URL(env.ECLOSET_ORIGIN || 'http://127.0.0.1:6690').origin;
const SECURE = ORIGIN.startsWith('https:');
const GATE_PORT = Number(env.ECLOSET_GATE_PORT || 6690);
const APP_PORT = Number(env.ECLOSET_APP_PORT || 6684);
const PYTHON = env.ECLOSET_PYTHON || 'python';
const BACKUP_DIR = env.ECLOSET_BACKUPS ? path.resolve(env.ECLOSET_BACKUPS) : path.join(path.dirname(DATA), 'ecloset-backups');
const BACKUP_KEEP = Number(env.ECLOSET_BACKUP_KEEP || 14);
const BACKUP_HOUR = Number(env.ECLOSET_BACKUP_HOUR ?? 4); // -1 = off
const COOKIE = 'ecloset_session';
const YEAR = 365 * 24 * 3600;

fs.mkdirSync(STATE, { recursive: true });
const USERS_FILE = path.join(STATE, 'users.json');
const CONFIG_FILE = path.join(STATE, 'config.json');
const LOG_FILE = path.join(STATE, 'gate.log');

function log(...parts) {
  const line = `${new Date().toISOString()} ${parts.join(' ')}\n`;
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 2_000_000) fs.renameSync(LOG_FILE, LOG_FILE + '.old');
    fs.appendFileSync(LOG_FILE, line);
  } catch {}
  process.stdout.write(line);
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, value) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

// ---- household code (needed to create an account) ----
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function newCode() {
  return Array.from(crypto.randomBytes(8), (b) => CODE_CHARS[b % CODE_CHARS.length]).join('');
}
const config = readJson(CONFIG_FILE, {});
if (!config.householdCode) { config.householdCode = newCode(); writeJson(CONFIG_FILE, config); }

// ---- accounts ----
let users = readJson(USERS_FILE, []);
const saveUsers = () => writeJson(USERS_FILE, users);
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const hashPin = (pin, salt) => crypto.scryptSync(pin, salt, 32, { N: 16384, r: 8, p: 1 }).toString('hex');
const validPin = (p) => typeof p === 'string' && /^\d{4}$/.test(p);
const cleanName = (n) => (typeof n === 'string' ? n.trim().replace(/\s+/g, ' ') : '');
const findUser = (name) => users.find((u) => u.name.toLowerCase() === cleanName(name).toLowerCase());
function pinMatches(u, pin) {
  const a = Buffer.from(hashPin(pin, u.salt), 'hex');
  const b = Buffer.from(u.pinHash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function equalText(a, b) {
  const x = Buffer.from(sha(String(a))), y = Buffer.from(sha(String(b)));
  return crypto.timingSafeEqual(x, y);
}

// Wrong PINs/codes from anywhere: past 30 in 10 minutes, all sign-ins pause for 10 minutes.
let failTimes = [];
let pausedUntil = 0;
function noteFailure() {
  const now = Date.now();
  failTimes = failTimes.filter((t) => now - t < 600_000);
  failTimes.push(now);
  if (failTimes.length >= 30) { pausedUntil = now + 600_000; failTimes = []; log('sign-in paused: too many failures'); }
}

function issueSession(u) {
  const token = crypto.randomBytes(32).toString('base64url');
  u.tokens = (u.tokens || []).slice(-9);
  u.tokens.push({ hash: sha(token), created: Date.now() });
  saveUsers();
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${YEAR}${SECURE ? '; Secure' : ''}`;
}
function sessionToken(req) {
  const m = /(?:^|;\s*)ecloset_session=([A-Za-z0-9_-]+)/.exec(req.headers.cookie || '');
  return m ? m[1] : null;
}
function signedInUser(req) {
  const token = sessionToken(req);
  if (!token) return null;
  const h = sha(token);
  return users.find((u) => (u.tokens || []).some((t) => t.hash === h)) || null;
}

// ---- helpers ----
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const PUBLIC_FILES = new Set(['login.html', 'login.css', 'login.js', 'manifest.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png']);
function send(res, status, body, headers = {}) {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': typeof body === 'object' && !Buffer.isBuffer(body) ? 'application/json' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers,
  });
  res.end(data);
}
function readBody(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('too big')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')); } catch { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
}
const sameOrigin = (req) => req.headers.origin === undefined || req.headers.origin === ORIGIN;

// ---- the Python app ----
let app = null, appReady = false, maintenance = false, active = 0, stopping = false;
function startApp() {
  if (stopping || maintenance) return;
  appReady = false;
  const child = spawn(PYTHON, [path.join(ROOT, 'runtime', 'server.py'), '--data', DATA, '--port', String(APP_PORT)], {
    cwd: ROOT, env: { ...env, CLOSETLINT_ORIGIN: ORIGIN, PYTHONUTF8: '1', PYTHONUNBUFFERED: '1' }, windowsHide: true,
  });
  app = child;
  const onOut = (d) => {
    const text = d.toString();
    if (!appReady && text.includes('Open http://')) { appReady = true; log('app ready'); }
    for (const line of text.split(/\r?\n/)) if (line.trim()) log('[app]', line.slice(0, 500));
  };
  child.stdout.on('data', onOut);
  child.stderr.on('data', onOut);
  child.on('error', (e) => log('app could not start:', e.message));
  child.on('exit', (code) => {
    if (app === child) { app = null; appReady = false; }
    if (!stopping && !maintenance) { log('app stopped, code', code, '- restarting in 3 s'); setTimeout(startApp, 3000); }
  });
}
function stopApp() {
  return new Promise((resolve) => {
    if (!app) return resolve();
    const child = app;
    child.once('exit', () => resolve());
    child.kill();
    setTimeout(resolve, 10_000);
  });
}

function proxy(req, res) {
  if (maintenance) return send(res, 503, { error: 'eCloset is saving its nightly backup. Try again in a minute.' });
  if (!appReady) return send(res, 503, { error: 'eCloset is starting up. Try again in a moment.' });
  const headers = { ...req.headers };
  for (const k of Object.keys(headers)) {
    if (k === 'cookie' || k === 'forwarded' || k.startsWith('x-forwarded-') || k.startsWith('tailscale-') || ['connection', 'upgrade', 'expect'].includes(k)) delete headers[k];
  }
  headers.host = `127.0.0.1:${APP_PORT}`;
  if (headers.origin !== undefined) headers.origin = `http://127.0.0.1:${APP_PORT}`;
  active++;
  let done = false;
  const finish = () => { if (!done) { done = true; active--; } };
  const upstream = http.request({ host: '127.0.0.1', port: APP_PORT, method: req.method, path: req.url, headers }, (up) => {
    const out = { ...up.headers, 'cache-control': 'private, no-store' };
    if (SECURE) out['strict-transport-security'] = 'max-age=31536000';
    delete out.connection;
    res.writeHead(up.statusCode, out);
    up.pipe(res);
    up.on('end', finish);
    up.on('error', finish);
  });
  upstream.setTimeout(300_000, () => upstream.destroy(new Error('timeout')));
  upstream.on('error', (e) => {
    finish();
    log('proxy error:', e.message);
    if (!res.headersSent) send(res, 502, { error: 'eCloset could not answer. Try again.' }); else res.destroy();
  });
  res.on('close', finish);
  req.pipe(upstream);
}

// ---- requests ----
async function handle(req, res) {
  const url = new URL(req.url, ORIGIN);
  const p = url.pathname;
  const okHosts = [new URL(ORIGIN).host, `127.0.0.1:${GATE_PORT}`, `localhost:${GATE_PORT}`];
  if (!okHosts.includes(req.headers.host)) return send(res, 403, { error: 'Wrong address.' });
  if (!sameOrigin(req)) return send(res, 403, { error: 'Wrong address.' });

  if (p.startsWith('/ecloset/')) {
    const file = p.slice('/ecloset/'.length);
    if (req.method === 'GET' && file === 'login') return serveFile(res, 'login.html');
    if (req.method === 'GET' && PUBLIC_FILES.has(file)) return serveFile(res, file, file.endsWith('.png') || file.endsWith('.webmanifest') ? 'public, max-age=86400' : 'no-store');
    if (req.method === 'POST' && ['login', 'register', 'logout'].includes(file)) return auth(file, req, res);
    return send(res, 404, { error: 'Not found.' });
  }

  if (!signedInUser(req)) {
    const wantsPage = req.method === 'GET' && (req.headers.accept || '').includes('text/html');
    if (wantsPage) return send(res, 302, '', { Location: '/ecloset/login' });
    return send(res, 401, { error: 'Please sign in to eCloset again.' });
  }
  proxy(req, res);
}

function serveFile(res, file, cache = 'no-store') {
  fs.readFile(path.join(PUBLIC, file), (err, data) => {
    if (err) return send(res, 404, { error: 'Not found.' });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': cache, 'X-Content-Type-Options': 'nosniff' });
    res.end(data);
  });
}

async function auth(action, req, res) {
  if (action === 'logout') {
    const token = sessionToken(req);
    if (token) {
      const h = sha(token);
      for (const u of users) u.tokens = (u.tokens || []).filter((t) => t.hash !== h);
      saveUsers();
    }
    return send(res, 200, { ok: true }, { 'Set-Cookie': `${COOKIE}=; Path=/; Max-Age=0` });
  }
  let body;
  try { body = await readBody(req); } catch { return send(res, 400, { error: 'Bad request.' }); }
  if (Date.now() < pausedUntil) return send(res, 429, { error: 'Too many wrong tries. Wait 10 minutes.' });
  const name = cleanName(body.name);
  const { pin } = body;

  if (action === 'register') {
    if (!body.code || !equalText(String(body.code).toUpperCase().replace(/\s/g, ''), config.householdCode)) {
      noteFailure();
      return send(res, 403, { error: 'That household code isn’t right.' });
    }
    if (name.length < 1 || name.length > 24) return send(res, 400, { error: 'Pick a name up to 24 characters.' });
    if (!validPin(pin)) return send(res, 400, { error: 'PIN must be 4 digits.' });
    if (findUser(name)) return send(res, 409, { error: 'That name is taken.' });
    const salt = crypto.randomBytes(16).toString('hex');
    const u = { name, salt, pinHash: hashPin(pin, salt), tokens: [], fails: 0, lockedUntil: 0, lockCount: 0, created: Date.now() };
    users.push(u);
    log('account created:', name);
    return send(res, 200, { ok: true, name }, { 'Set-Cookie': issueSession(u) });
  }

  // login
  const u = findUser(name);
  if (!u || !validPin(pin)) { noteFailure(); return send(res, 401, { error: 'Wrong name or PIN.' }); }
  if (Date.now() < u.lockedUntil) {
    return send(res, 423, { error: `Too many wrong PINs. Try again in ${Math.ceil((u.lockedUntil - Date.now()) / 60000)} min.` });
  }
  if (!pinMatches(u, pin)) {
    noteFailure();
    u.fails = (u.fails || 0) + 1;
    if (u.fails >= 5) { u.lockCount = (u.lockCount || 0) + 1; u.lockedUntil = Date.now() + 15 * 60_000 * 2 ** (u.lockCount - 1); u.fails = 0; }
    saveUsers();
    return send(res, 401, { error: 'Wrong name or PIN.' });
  }
  u.fails = 0; u.lockCount = 0; u.lockedUntil = 0;
  log('signed in:', u.name);
  return send(res, 200, { ok: true, name: u.name }, { 'Set-Cookie': issueSession(u) });
}

// ---- nightly backup ----
function backupName() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `ecloset-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.zip`;
}
async function runBackup() {
  if (maintenance) return;
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const target = path.join(BACKUP_DIR, backupName());
  log('backup starting:', target);
  maintenance = true;
  const waitStart = Date.now();
  while (active > 0 && Date.now() - waitStart < 60_000) await new Promise((r) => setTimeout(r, 500));
  await stopApp();
  const code = await new Promise((resolve) => {
    const child = spawn(PYTHON, [path.join(ROOT, 'runtime', 'server.py'), '--data', DATA, '--export-backup', target, '--prepare-only'], {
      cwd: ROOT, env: { ...env, CLOSETLINT_ORIGIN: ORIGIN, PYTHONUTF8: '1' }, windowsHide: true,
    });
    child.stdout.on('data', (d) => log('[backup]', d.toString().trim().slice(0, 300)));
    child.stderr.on('data', (d) => log('[backup]', d.toString().trim().slice(0, 300)));
    child.on('exit', resolve);
    child.on('error', () => resolve(-1));
  });
  maintenance = false;
  startApp();
  log(code === 0 ? 'backup done' : `backup FAILED (code ${code})`);
  if (code === 0) {
    const old = fs.readdirSync(BACKUP_DIR).filter((f) => /^ecloset-.*\.zip$/.test(f)).sort();
    for (const f of old.slice(0, Math.max(0, old.length - BACKUP_KEEP))) fs.rmSync(path.join(BACKUP_DIR, f), { force: true });
  }
}
let lastBackupDay = null;
setInterval(() => {
  const now = new Date();
  const day = now.toDateString();
  if (BACKUP_HOUR >= 0 && now.getHours() === BACKUP_HOUR && lastBackupDay !== day) { lastBackupDay = day; runBackup(); }
}, 60_000);

// ---- command line: node gate.mjs code | new-code | users | reset-pin <name> <pin>
// (stop the eCloset task before reset-pin/new-code, or the running gate keeps its old copy) ----
const [cmd, ...args] = process.argv.slice(2);
if (cmd === 'code') { console.log(config.householdCode); process.exit(0); }
if (cmd === 'new-code') { config.householdCode = newCode(); writeJson(CONFIG_FILE, config); console.log(config.householdCode); process.exit(0); }
if (cmd === 'users') { for (const u of users) console.log(u.name, '- created', new Date(u.created).toISOString().slice(0, 10)); process.exit(0); }
if (cmd === 'reset-pin') {
  const u = findUser(args[0] || '');
  if (!u || !validPin(args[1])) { console.error('Usage: node gate.mjs reset-pin <name> <4-digit pin>'); process.exit(1); }
  u.salt = crypto.randomBytes(16).toString('hex'); u.pinHash = hashPin(args[1], u.salt); u.tokens = []; u.fails = 0; u.lockedUntil = 0; u.lockCount = 0;
  saveUsers(); console.log('PIN reset for', u.name); process.exit(0);
}
if (cmd) { console.error('Commands: code | new-code | users | reset-pin <name> <pin>'); process.exit(1); }

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => { log('error:', e.message); if (!res.headersSent) send(res, 500, { error: 'Something went wrong.' }); });
});
server.requestTimeout = 300_000;
server.headersTimeout = 30_000;
server.listen(GATE_PORT, '127.0.0.1', () => log(`gate on http://127.0.0.1:${GATE_PORT} for ${ORIGIN}; data ${DATA}`));
startApp();

function shutdown() { stopping = true; server.close(); if (app) app.kill(); setTimeout(() => process.exit(0), 1500).unref(); }
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
