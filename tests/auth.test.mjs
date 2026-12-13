import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createHmac } from 'node:crypto';
import { createAuth, issueSessionCookie, verifySessionCookie, authConfigured } from '../server/auth.mjs';
const configuration = () => ({ VTO_ACCESS_TOKEN: 'fixture-access-not-production', VTO_SESSION_SECRET: 'fixture-signing-secret-'.repeat(3) });
function sign(value, config) { const p = Buffer.from(JSON.stringify(value)).toString('base64url'); return p + '.' + createHmac('sha256', config.VTO_SESSION_SECRET).update(p).digest('base64url'); }
function invoke(middleware, req) {
  const result = { status: 200, headers: {}, next: false };
  const res = { set: (name, value) => { typeof name === 'string' ? result.headers[name] = value : Object.assign(result.headers, name); return res; }, status: code => { result.status = code; return res; }, json: body => { result.body = body; return res; } };
  middleware(req, res, () => { result.next = true; }); return result;
}
async function fixture(t, options = {}) {
  const config = options.config || configuration(), auth = createAuth({ ...options, config }), app = express();
  app.use('/api', auth.guard); app.use('/api/auth', auth.router); app.get('/api/private', auth.requireAuth, (_req, res) => res.json({ ok: true }));
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve)); config.PORT = String(server.address().port);
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { config, request: (path, options = {}) => fetch('http://127.0.0.1:' + config.PORT + path, { ...options, headers: { 'content-type': 'application/json', ...options.headers } }) };
}
test('sessions expire in eight hours and revoke on token or secret rotation', () => {
  const config = configuration(), now = 1800000000, cookie = issueSessionCookie(config, now);
  assert.ok(verifySessionCookie(cookie, config, now)); assert.ok(verifySessionCookie(cookie, config, now + 28799));
  assert.equal(verifySessionCookie(cookie, config, now + 28800), false); assert.equal(verifySessionCookie(cookie + 'x', config, now), false);
  assert.equal(verifySessionCookie(cookie, { ...config, VTO_ACCESS_TOKEN: 'rotated' }, now), false);
  assert.equal(verifySessionCookie(cookie, { ...config, VTO_SESSION_SECRET: 'other'.repeat(10) }, now), false);
  const body = JSON.parse(Buffer.from(cookie.split('.')[0], 'base64url')); assert.equal(body.exp - now, 28800);
  assert.ok(!JSON.stringify(body).includes(config.VTO_ACCESS_TOKEN));
  for (const bad of [{ ...body, v: true }, { ...body, exp: now + 999999 }, { ...body, nonce: '' }, { ...body, extra: 1 }, { ...body, tokenHash: 'bad' }]) assert.equal(verifySessionCookie(sign(bad, config), config, now), false);
});
test('missing configuration fails closed regardless of disable flags', () => {
  assert.equal(authConfigured({}), false); assert.equal(authConfigured({ ...configuration(), VTO_SESSION_SECRET: 'short' }), false);
  assert.equal(invoke(createAuth({ config: { VTO_AUTH_REQUIRED: 'false' } }).requireAuth, { headers: {} }).status, 503);
});
test('guard rejects foreign hosts, cross-site API navigation and untrusted local proxy approval', () => {
  const auth = createAuth({ config: { ...configuration(), PORT: '4310' } });
  const req = { originalUrl: '/api/topics', method: 'GET', headers: { host: '127.0.0.1:4310' }, socket: { remoteAddress: '127.0.0.1', localPort: 4310 } };
  assert.equal(invoke(auth.guard, req).next, true);
  for (const headers of [{ host: 'evil.test' }, { origin: 'https://evil.test' }, { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' }, { 'sec-fetch-site': 'same-site' }]) assert.equal(invoke(auth.guard, { ...req, headers: { ...req.headers, ...headers } }).status, 403);
  assert.equal(invoke(auth.guard, { ...req, originalUrl: '/API/topics', headers: { ...req.headers, origin: 'https://evil.test' } }).status, 403);
  assert.equal(invoke(auth.guard, { ...req, headers: { ...req.headers, 'x-forwarded-host': 'evil.test' } }).next, true);
  assert.equal(invoke(auth.guard, { ...req, socket: { remoteAddress: '8.8.8.8', localPort: 4310 } }).status, 403);
  assert.equal(invoke(auth.guard, { ...req, originalUrl: '/', headers: { host: 'evil.test', 'sec-fetch-site': 'cross-site' } }).next, true);
});
test('Vercel permits exact configured hosts and secure forwarded protocol only', () => {
  const auth = createAuth({ config: { ...configuration(), VERCEL: '1', VTO_PUBLIC_URL: 'https://vto.example.test', VERCEL_URL: 'preview.vercel.app' } });
  const req = { originalUrl: '/api/auth/session', method: 'GET', headers: { host: 'vto.example.test', origin: 'https://vto.example.test' }, socket: {} };
  assert.equal(invoke(auth.guard, req).next, true); assert.equal(invoke(auth.guard, { ...req, headers: { host: 'arbitrary.vercel.app' } }).status, 403);
  assert.equal(invoke(auth.guard, { ...req, headers: { ...req.headers, 'x-forwarded-proto': 'http' } }).status, 403);
});
test('login issues HttpOnly Lax cookie, private API requires it, logout clears it', async t => {
  const { request, config } = await fixture(t);
  assert.deepEqual(await (await request('/api/auth/session')).json(), { authenticated: false }); assert.equal((await request('/api/private')).status, 401);
  assert.equal((await request('/api/auth/login', { method: 'POST', body: '{"token":"wrong"}' })).status, 401);
  const login = await request('/api/auth/login', { method: 'POST', body: JSON.stringify({ token: config.VTO_ACCESS_TOKEN }) }); assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie'); for (const pattern of [/HttpOnly/, /SameSite=Lax/, /Path=\//, /Max-Age=28800/]) assert.match(cookie, pattern);
  const header = cookie.split(';')[0]; assert.equal((await request('/api/private', { headers: { cookie: header } })).status, 200);
  assert.equal((await request('/api/private', { headers: { cookie: header + '; ' + header } })).status, 401);
  const logout = await request('/api/auth/logout', { method: 'POST', headers: { cookie: header }, body: '{}' }); assert.equal(logout.status, 200);
  assert.match(logout.headers.get('set-cookie'), /Expires=Thu, 01 Jan 1970/);
});
test('durable rate limit receives a hashed key and store errors fail closed', async t => {
  let key; const denied = await fixture(t, { consumeAttempt: async value => { key = value; return { allowed: false, retryAfter: 12 }; } });
  const response = await denied.request('/api/auth/login', { method: 'POST', body: JSON.stringify({ token: denied.config.VTO_ACCESS_TOKEN }) });
  assert.equal(response.status, 429); assert.equal(response.headers.get('retry-after'), '12'); assert.match(key, /^[a-f0-9]{64}$/);
  const broken = await fixture(t, { consumeAttempt: async () => { throw Error('private-storage-detail'); } });
  const failure = await broken.request('/api/auth/login', { method: 'POST', body: JSON.stringify({ token: broken.config.VTO_ACCESS_TOKEN }) }); assert.equal(failure.status, 503); assert.ok(!(await failure.text()).includes('private-storage-detail'));
});
test('cloud login sets Secure cookie and cross-site posts never consume an attempt', async t => {
  let attempts = 0;
  const config = { ...configuration(), VERCEL: '1', VTO_PUBLIC_URL: 'https://vto.example.test' };
  const { request } = await fixture(t, { config, consumeAttempt: async () => { attempts++; return { allowed: true, retryAfter: 0 }; } });
  const headers = { host: 'vto.example.test', 'x-forwarded-host': 'vto.example.test', 'x-forwarded-proto': 'https', origin: 'https://vto.example.test' };
  const rejected = await request('/api/auth/login', { method: 'POST', headers: { ...headers, origin: 'https://evil.test' }, body: JSON.stringify({ token: config.VTO_ACCESS_TOKEN }) });
  assert.equal(rejected.status, 403); assert.equal(attempts, 0);
  const login = await request('/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ token: config.VTO_ACCESS_TOKEN }) });
  assert.equal(login.status, 200); assert.match(login.headers.get('set-cookie'), /; Secure/); assert.equal(attempts, 1);
});

test('bounded memory fallback rejects the eleventh login attempt', async t => {
  const { request } = await fixture(t);
  for (let i = 0; i < 10; i++) assert.equal((await request('/api/auth/login', { method: 'POST', body: '{"token":"bad"}' })).status, 401);
  assert.equal((await request('/api/auth/login', { method: 'POST', body: '{"token":"bad"}' })).status, 429);
});
