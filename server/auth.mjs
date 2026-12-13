import express from 'express';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

const COOKIE = 'vto_session';
const LIFETIME = 8 * 60 * 60;
const digest = value => createHash('sha256').update(value, 'utf8').digest();
const equal = (a, b) => a.length === b.length && timingSafeEqual(a, b);
const loopback = address => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address);
export function authConfigured(config = {}) {
  return typeof config.VTO_ACCESS_TOKEN === 'string' && config.VTO_ACCESS_TOKEN.length > 0 && config.VTO_ACCESS_TOKEN.length <= 4096 &&
    typeof config.VTO_SESSION_SECRET === 'string' && [...config.VTO_SESSION_SECRET].length >= 32;
}
function decode(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) throw Error();
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.toString('base64url') !== value) throw Error();
  return bytes;
}
export function issueSessionCookie(config, unixSeconds = Math.floor(Date.now() / 1000)) {
  if (!authConfigured(config)) throw Error('Toegang is niet geconfigureerd.');
  const payload = Buffer.from(JSON.stringify({ v: 1, exp: unixSeconds + LIFETIME,
    tokenHash: digest(config.VTO_ACCESS_TOKEN).toString('hex'), nonce: randomBytes(16).toString('base64url') })).toString('base64url');
  return payload + '.' + createHmac('sha256', config.VTO_SESSION_SECRET).update(payload).digest('base64url');
}
export function verifySessionCookie(cookie, config, unixSeconds = Math.floor(Date.now() / 1000)) {
  if (!authConfigured(config) || typeof cookie !== 'string' || cookie.length > 4096) return false;
  try {
    const parts = cookie.split('.');
    if (parts.length !== 2) return false;
    const signature = decode(parts[1]);
    const expected = createHmac('sha256', config.VTO_SESSION_SECRET).update(parts[0]).digest();
    if (!equal(signature, expected)) return false;
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decode(parts[0])));
    if (!value || Object.keys(value).length !== 4 || !['v', 'exp', 'tokenHash', 'nonce'].every(key => Object.hasOwn(value, key)) || value.v !== 1 ||
      !Number.isSafeInteger(value.exp) || value.exp <= unixSeconds || value.exp > unixSeconds + LIFETIME + 60 ||
      typeof value.tokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(value.tokenHash) ||
      typeof value.nonce !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(value.nonce)) return false;
    return equal(Buffer.from(value.tokenHash, 'hex'), digest(config.VTO_ACCESS_TOKEN));
  } catch { return false; }
}
function readCookie(header) {
  if (typeof header !== 'string' || header.length > 8192) return null;
  const matches = header.split(';').map(item => item.trim()).filter(item => item.startsWith(COOKIE + '='));
  return matches.length === 1 ? matches[0].slice(COOKIE.length + 1) : null;
}
function originValue(value, bare = false) {
  try {
    if (typeof value !== 'string' || /[\s\\]/.test(value)) return null;
    const url = new URL(bare ? 'https://' + value : value);
    return url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash ? url.origin : null;
  } catch { return null; }
}
function requestTarget(req, config) {
  const cloud = config.VERCEL === '1';
  const host = cloud && req.headers['x-forwarded-host'] || req.headers.host;
  if (typeof host !== 'string' || /[\s/@\\?#,]/.test(host)) return null;
  if (cloud) {
    if (req.headers['x-forwarded-proto'] && req.headers['x-forwarded-proto'] !== 'https') return null;
    const target = originValue(host, true);
    const allowed = [originValue(config.VTO_PUBLIC_URL), originValue(config.VERCEL_URL, true), originValue(config.VERCEL_PROJECT_PRODUCTION_URL, true)].filter(Boolean);
    return target && allowed.includes(target) ? target : null;
  }
  if (!loopback(req.socket?.remoteAddress)) return null;
  try {
    const scheme = req.socket.encrypted ? 'https:' : 'http:';
    const url = new URL(scheme + '//' + host);
    const port = Number(config.PORT || 4310);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || Number(url.port || (scheme === 'https:' ? 443 : 80)) !== port || Number(req.socket.localPort) !== port) return null;
    return url.origin;
  } catch { return null; }
}
function memoryLimiter(now) {
  const attempts = new Map(), windowMs = 15 * 60 * 1000;
  return key => {
    const time = now();
    for (const [id, item] of attempts) if (item.expires <= time) attempts.delete(id);
    let item = attempts.get(key);
    if (!item) {
      if (attempts.size >= 2048) return { allowed: false, retryAfter: 900 };
      item = { count: 0, expires: time + windowMs }; attempts.set(key, item);
    }
    item.count++;
    return { allowed: item.count <= 10, retryAfter: Math.max(1, Math.ceil((item.expires - time) / 1000)) };
  };
}
export function createAuth({ config = {}, consumeAttempt, now = Date.now } = {}) {
  const router = express.Router(), consume = consumeAttempt || memoryLimiter(now);
  const fail = (res, status, error) => res.status(status).json({ error });
  const ready = res => authConfigured(config) || (fail(res, 503, 'Toegang is nog niet veilig geconfigureerd.'), false);
  function guard(req, res, next) {
    const path = (req.originalUrl || req.url || '').split('?')[0].toLowerCase();
    if (!(path === '/api' || path.startsWith('/api/'))) return next();
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY', 'Cross-Origin-Resource-Policy': 'same-origin' });
    const target = requestTarget(req, config);
    if (!target) return fail(res, 403, 'Dit aanvraagadres is niet toegestaan.');
    const origin = req.headers.origin, site = req.headers['sec-fetch-site'];
    if ((origin && origin !== target) || (site && !['same-origin', 'none'].includes(site))) return fail(res, 403, 'Een verzoek vanaf een andere website is niet toegestaan.');
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return fail(res, 415, 'Gebruik een JSON-verzoek.');
    next();
  }
  function requireAuth(req, res, next) {
    if (!ready(res)) return;
    if (!verifySessionCookie(readCookie(req.headers.cookie), config, Math.floor(now() / 1000))) return fail(res, 401, 'Log opnieuw in om verder te gaan.');
    next();
  }
  const cookieOptions = req => ({ httpOnly: true, sameSite: 'lax', path: '/', secure: config.VERCEL === '1' || !!req.socket?.encrypted });
  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  router.get('/session', (req, res) => {
    if (!ready(res)) return;
    res.json({ authenticated: verifySessionCookie(readCookie(req.headers.cookie), config, Math.floor(now() / 1000)) });
  });
  router.post('/login', express.json({ limit: 8192, strict: true }), async (req, res) => {
    if (!ready(res)) return;
    try {
      const forwarded = config.VERCEL === '1' && (req.headers['x-vercel-forwarded-for'] || req.headers['x-forwarded-for']);
      const candidate = typeof forwarded === 'string' ? forwarded.split(',').at(-1).trim() : req.socket?.remoteAddress;
      const ip = typeof candidate === 'string' && isIP(candidate) ? candidate : 'unknown';
      const key = createHmac('sha256', config.VTO_SESSION_SECRET).update('login:' + ip).digest('hex');
      const allowance = await consume(key);
      if (!allowance || typeof allowance.allowed !== 'boolean') throw Error();
      if (!allowance.allowed) {
        res.set('Retry-After', String(Math.max(1, Math.min(3600, Math.ceil(Number(allowance.retryAfter) || 900)))));
        return fail(res, 429, 'Te veel inlogpogingen. Probeer het later opnieuw.');
      }
      const token = req.body?.token;
      if (!req.body || Object.keys(req.body).length !== 1 || typeof token !== 'string' || token.length < 1 || token.length > 4096) return fail(res, 400, 'Vul een geldig toegangstoken in.');
      if (!equal(digest(token), digest(config.VTO_ACCESS_TOKEN))) return fail(res, 401, 'Het toegangstoken is niet geldig.');
      res.cookie(COOKIE, issueSessionCookie(config, Math.floor(now() / 1000)), { ...cookieOptions(req), maxAge: LIFETIME * 1000 });
      return res.json({ authenticated: true });
    } catch { return fail(res, 503, 'Aanmelden is tijdelijk niet beschikbaar.'); }
  });
  router.post('/logout', express.json({ limit: 1024, strict: true }), (req, res) => {
    if (!ready(res)) return;
    if (!req.body || Array.isArray(req.body) || Object.keys(req.body).length) return fail(res, 400, 'Gebruik een leeg JSON-object.');
    res.clearCookie(COOKIE, cookieOptions(req)); res.json({ authenticated: false });
  });
  router.use((error, _req, res, _next) => fail(res, error?.type === 'entity.too.large' ? 413 : 400, 'Het verzoek bevat ongeldige gegevens.'));
  return { router, requireAuth, guard };
}
