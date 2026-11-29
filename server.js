'use strict';
/* Snapmatch — server. Zero dependencies, Node 18+.  Run: node server.js */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { promisify } = require('util');
const { createApp } = require('./core.js');

const scrypt = promisify(crypto.scrypt);
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_BODY = 1.5 * 1024 * 1024; // photos arrive as data URLs

/* ───────────── storage ───────────── */
let db = {};
try { db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); }
catch (e) { if (e.code !== 'ENOENT') console.error('Cannot read data file:', e.message); }

function writeNow() {
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, DATA_FILE);
}
let saveTimer = null;
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try { writeNow(); } catch (e) { console.error('save failed:', e.message); }
  }, 300);
}
function shutdown() { try { writeNow(); } catch {} process.exit(0); }
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

/* ───────────── realtime (SSE) ───────────── */
const streams = new Map(); // userId -> Set<res>
function emit(userId, type, payload) {
  const set = streams.get(userId);
  if (!set) return;
  const data = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of set) res.write(data);
}

/* ───────────── app core ───────────── */
const env = {
  now: () => Date.now(),
  id: () => crypto.randomBytes(8).toString('hex'),
  token: () => crypto.randomBytes(32).toString('base64url'),
  sha: s => crypto.createHash('sha256').update(s).digest('hex'),
  async hashPassword(pw) {
    const salt = crypto.randomBytes(16);
    return salt.toString('hex') + ':' + (await scrypt(pw, salt, 64)).toString('hex');
  },
  async verifyPassword(pw, stored) {
    const [saltHex, keyHex] = String(stored).split(':');
    const key = await scrypt(pw, Buffer.from(saltHex, 'hex'), 64);
    const expected = Buffer.from(keyHex, 'hex');
    return expected.length === key.length && crypto.timingSafeEqual(key, expected);
  },
};
const app = createApp({ db, env, emit, onChange: save });
setInterval(() => app.sweep(), 5000).unref();
setInterval(() => {
  const cutoff = Date.now() - 30 * 24 * 3600e3;
  for (const [h, s] of Object.entries(db.sessions)) if (s.createdAt < cutoff) delete db.sessions[h];
}, 3600e3).unref();

/* ───────────── http ───────────── */
function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0, dead = false;
    req.on('data', c => {
      if (dead) return;
      size += c.length;
      if (size > MAX_BODY) { dead = true; reject({ status: 413, message: 'Слишком большой запрос' }); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (dead) return;
      if (!chunks.length) return resolve({});
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(v && typeof v === 'object' && !Array.isArray(v) ? v : {});
      } catch { reject({ status: 400, message: 'Некорректный JSON' }); }
    });
    req.on('error', reject);
  });
}

function openStream(req, res, url) {
  const conn = app.connect(url.searchParams.get('token'));
  if (!conn) return sendJson(res, 401, { error: 'Требуется вход' });
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 2000\n\n');
  let set = streams.get(conn.userId);
  if (!set) streams.set(conn.userId, (set = new Set()));
  set.add(res);
  const beat = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => {
    clearInterval(beat);
    set.delete(res);
    if (!set.size && streams.get(conn.userId) === set) streams.delete(conn.userId);
    app.disconnect(conn.userId);
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8',
};
function serveStatic(res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { return sendJson(res, 400, { error: 'Bad request' }); }
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return sendJson(res, 403, { error: 'Forbidden' });
  fs.readFile(file, (err, data) => {
    if (err) return sendJson(res, 404, { error: 'Не найдено' });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; " +
    "img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/stream' && req.method === 'GET') return openStream(req, res, url);
    if (url.pathname.startsWith('/api/')) {
      const header = req.headers.authorization || '';
      const body = req.method === 'POST' ? await readJson(req) : {};
      const out = await app.handle({
        method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body,
        token: header.startsWith('Bearer ') ? header.slice(7) : null, ip: req.socket.remoteAddress,
      });
      return sendJson(res, out.status, out.body);
    }
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' });
    serveStatic(res, url.pathname);
  } catch (e) {
    if (e && e.status) return sendJson(res, e.status, { error: e.message });
    console.error(e);
    if (!res.headersSent) sendJson(res, 500, { error: 'Внутренняя ошибка сервера' });
  }
});

server.listen(PORT, HOST, () => console.log(`Snapmatch запущен: http://localhost:${PORT}`));
