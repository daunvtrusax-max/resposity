import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const WINDOW_MS = 60_000;
const ACCT_FAILS_MAX = 20;
const ACCT_FAILS_WINDOW_MS = 30 * 60_000;
const DEFAULT_HWID = 'DEFAULT_LOADER_HWID';
const PLANS = { alpha: { role: 'alpha' } };

export function loadDotEnv(file = '.env') {
  try {
    for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq < 1) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
      if (process.env[key] === undefined) process.env[key] = val;
    }
  } catch {}
}

export function computeAccess(row) {
  const role = String(row.role || 'user').toLowerCase();
  const plan = String(row.subscription_type || '').toLowerCase();
  const planKey = Object.prototype.hasOwnProperty.call(PLANS, plan) ? plan : null;
  const expires = row.subscription_expires_at ? new Date(row.subscription_expires_at) : null;
  const subActive = !!planKey && (!expires || expires.getTime() > Date.now());
  const banUntil = row.banned_until ? new Date(row.banned_until) : null;
  const banned = !!(banUntil && banUntil.getTime() > Date.now());
  let effective = role;
  if (effective === 'user' && subActive && PLANS[planKey].role) effective = PLANS[planKey].role;
  return {
    role: effective,
    subActive,
    plan: subActive ? planKey : '',
    expiresAt: subActive && expires ? expires.toISOString() : '',
    banned,
    banReason: banned ? row.ban_reason || '' : '',
    bannedUntil: banned ? banUntil.toISOString() : ''
  };
}

export function buildIdentity(row) {
  const a = computeAccess(row);
  return {
    uid: row.id,
    user: row.username,
    role: a.role,
    hwid: row.hwid || '',
    subscription_active: a.subActive,
    subscription_type: a.plan,
    subscription_expires_at: a.expiresAt
  };
}

export async function createPgDb(url) {
  const { default: postgres } = await import('postgres');
  const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url);
  const needSsl = !local && !/sslmode=/.test(url);
  const sql = postgres(url, { max: 5, prepare: false, idle_timeout: 30, connect_timeout: 10, ssl: needSsl ? 'require' : undefined });
  return {
    query: (text, params = []) => sql.unsafe(text, params),
    close: () => sql.end({ timeout: 2 }).catch(() => {})
  };
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export function createApp({ db, env = process.env, bcrypt = null } = {}) {
  const TRUST_PROXY = env.TRUST_PROXY === '1';
  const AUTH_LIMIT = parseInt(env.AUTH_PER_MIN) || 10;
  const ipHits = new Map();
  const acctFails = new Map();

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of ipHits) if (!v.some((t) => now - t < WINDOW_MS)) ipHits.delete(k);
  }, 5 * 60_000);
  sweep.unref();

  function ipAllowed(ip) {
    const now = Date.now();
    const hits = (ipHits.get(ip) || []).filter((t) => now - t < WINDOW_MS);
    if (hits.length >= AUTH_LIMIT) {
      ipHits.set(ip, hits);
      return false;
    }
    hits.push(now);
    ipHits.set(ip, hits);
    return true;
  }

  function clientIp(req) {
    if (TRUST_PROXY) {
      const cf = req.headers['cf-connecting-ip'];
      if (cf) return String(cf).trim();
      const xf = req.headers['x-forwarded-for'];
      if (xf) return String(xf).split(',')[0].trim();
    }
    return req.socket.remoteAddress || 'unknown';
  }

  function acctLocked(key) {
    const e = acctFails.get(key);
    return !!e && Date.now() - e.t < ACCT_FAILS_WINDOW_MS && e.n >= ACCT_FAILS_MAX;
  }

  function noteFail(key) {
    const now = Date.now();
    const e = acctFails.get(key);
    if (!e || now - e.t >= ACCT_FAILS_WINDOW_MS) acctFails.set(key, { n: 1, t: now });
    else e.n++;
    if (acctFails.size > 5000) acctFails.clear();
  }

  async function verifyPassword(plain, stored) {
    if (stored == null) return false;
    const s = String(stored);
    if (/^\$2[aby]\$/.test(s)) {
      if (!bcrypt) {
        console.error('[login] у пользователя bcrypt-хеш, но bcryptjs не установлен (npm i bcryptjs)');
        return false;
      }
      return bcrypt.compare(String(plain), s);
    }
    return safeEqual(plain, s);
  }

  async function isHwidBanned(hwid) {
    try {
      const r = await db.query('SELECT 1 FROM banned_hwids WHERE hwid=$1 AND (expires_at IS NULL OR expires_at > NOW()) LIMIT 1', [hwid]);
      return r.length > 0;
    } catch {
      return false;
    }
  }

  async function login(body, ip) {
    const loginName = String(body.login || body.user || '').trim().toLowerCase();
    const pass = String(body.password || body.pass || '');
    const hwid = String(body.hwid || '').trim();
    if (!loginName || !pass || !hwid || loginName.length > 120 || pass.length > 128 || hwid.length > 128) return { status: 400, error: 'bad_request' };
    if (!ipAllowed(ip)) return { status: 429, error: 'rate_limited' };
    if (acctLocked('acct:' + loginName)) return { status: 429, error: 'rate_limited' };
    if (await isHwidBanned(hwid)) return { status: 403, error: 'banned', ban_reason: 'Устройство заблокировано' };

    let row;
    try {
      const r = await db.query(
        'SELECT id, username, password, role, hwid, subscription_type, subscription_expires_at, banned_until, ban_reason FROM users WHERE email=$1 OR lower(username)=$1 LIMIT 1',
        [loginName]
      );
      row = r[0];
    } catch (e) {
      console.error('[login] db error:', e.message);
      return { status: 500, error: 'server_error' };
    }
    if (!row || !(await verifyPassword(pass, row.password))) {
      noteFail('acct:' + loginName);
      return { status: 401, error: 'bad_credentials' };
    }
    acctFails.delete('acct:' + loginName);

    const access = computeAccess(row);
    if (access.banned) return { status: 403, error: 'banned', banned_until: access.bannedUntil, ban_reason: access.banReason };
    if (row.hwid && row.hwid !== hwid && hwid !== DEFAULT_HWID) return { status: 403, error: 'device_mismatch' };
    if (!row.hwid && hwid !== DEFAULT_HWID) {
      try {
        await db.query("UPDATE users SET hwid=$1 WHERE id=$2 AND (hwid IS NULL OR hwid='')", [hwid, row.id]);
        row.hwid = hwid;
      } catch (e) {
        console.error('[login] hwid bind failed:', e.message);
        return { status: 500, error: 'server_error' };
      }
    }
    return { status: 200, identity: buildIdentity(row) };
  }

  function send(res, status, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  }

  function readJson(req) {
    return new Promise((resolve) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > 4096) {
          resolve(null);
          req.destroy();
        } else chunks.push(c);
      });
      req.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
        } catch {
          resolve(null);
        }
      });
      req.on('error', () => resolve(null));
    });
  }

  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://x').pathname;
    try {
      if (pathname === '/health' && req.method === 'GET') return send(res, 200, { ok: true });
      if (pathname === '/auth/login') {
        if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method_not_allowed' });
        const body = await readJson(req);
        if (!body || typeof body !== 'object') return send(res, 400, { ok: false, error: 'bad_request' });
        const r = await login(body, clientIp(req));
        if (r.identity) return send(res, 200, { ok: true, ...r.identity });
        const { status, ...rest } = r;
        return send(res, status, { ok: false, ...rest });
      }
      send(res, 404, { ok: false, error: 'not_found' });
    } catch (e) {
      console.error('[http] error:', e.message);
      if (!res.headersSent) send(res, 500, { ok: false, error: 'server_error' });
    }
  });

  return {
    server,
    listen: (port, host) => new Promise((resolve) => server.listen(port, host, () => resolve(server.address()))),
    async close() {
      clearInterval(sweep);
      await new Promise((r) => server.close(() => r()));
      if (db.close) await db.close();
    }
  };
}

async function main() {
  loadDotEnv();
  const url = process.env.DB_URL || process.env.DATABASE_URL;
  if (!url) {
    console.error('[fatal] не задан DB_URL (строка подключения к базе сайта)');
    process.exit(1);
  }
  const db = await createPgDb(url);
  let bcrypt = null;
  try {
    bcrypt = (await import('bcryptjs')).default;
  } catch {}
  const app = createApp({ db, bcrypt });
  const port = parseInt(process.env.PORT) || 8787;
  const host = process.env.HOST || '127.0.0.1';
  await app.listen(port, host);
  console.log(`[login] слушаю ${host}:${port} · POST /auth/login`);
  try {
    await db.query('SELECT 1');
    console.log('[login] база данных: OK');
  } catch (e) {
    console.error('[login] база данных: ОШИБКА -', e.message);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
