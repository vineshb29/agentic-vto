import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { randomUUID } from 'node:crypto';
import { createCloudApp } from '../server/cloud-app.mjs';
import { mockCosmos, cloudConfig, cloudTopic } from './cloud-store.test.mjs';
import { fakeCloudIntegrations } from './cloud-runner.test.mjs';

async function fixture(t, { integrations = fakeCloudIntegrations(), config: overrides = {} } = {}) {
  const mock = mockCosmos(), store = mock.store();
  const config = { ...cloudConfig, VTO_ACCESS_TOKEN: 'unit-test-access', VTO_SESSION_SECRET: 'unit-test-signing-secret-at-least-thirty-two', PORT: '0', ...overrides };
  const app = createCloudApp({ config, store, integrations });
  const server = createServer(app); await new Promise((done) => server.listen(0, '127.0.0.1', done));
  config.PORT = String(server.address().port);
  const base = 'http://127.0.0.1:' + config.PORT;
  let cookie;
  t.after(async () => { await app.locals.close(); await new Promise((done) => { server.close(done); server.closeAllConnections(); }); });
  async function request(path, { method = 'GET', body, authenticated = true, headers = {}, raw } = {}) {
    return new Promise((resolve, reject) => {
      const req = httpRequest(base + path, { method, headers: {
        ...(!['GET', 'HEAD'].includes(method) ? { 'content-type': 'application/json' } : {}),
        ...(config.VERCEL === '1' ? { host: 'vto.example.test', 'x-forwarded-host': 'vto.example.test', 'x-forwarded-proto': 'https' } : {}),
        ...(authenticated && cookie ? { cookie } : {}), ...headers,
      } }, (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8'); let json;
          try { json = JSON.parse(text); } catch { /* Export and no-content responses are tested separately. */ }
          resolve({ status: response.statusCode, json, text, headers: new Headers(Object.entries(response.headers).map(([key, value]) => [key, Array.isArray(value) ? value.join(', ') : String(value)])) });
        });
      });
      req.on('error', reject); req.end(raw ?? (body === undefined ? undefined : JSON.stringify(body)));
    });
  }
  async function login() {
    const response = await request('/api/auth/login', { method: 'POST', body: { token: config.VTO_ACCESS_TOKEN } });
    assert.equal(response.status, 200); cookie = response.headers.get('set-cookie').split(';')[0]; return response;
  }
  return { request, login, store, app, mock, integrations, config };
}

test('private cloud APIs require authentication before any source access', async (t) => {
  let called = 0;
  const f = await fixture(t, { integrations: fakeCloudIntegrations({ getHealth: async () => { called += 1; return {}; } }) });
  assert.deepEqual((await f.request('/api/auth/session')).json, { authenticated: false });
  for (const path of ['/api/health', '/api/topics', '/api/sessions', '/api/agendas']) assert.equal((await f.request(path)).status, 401);
  assert.equal(called, 0); assert.equal(f.mock.control.queries.length, 0);
  assert.equal((await f.request('/api/auth/login', { method: 'POST', body: { token: 'wrong' } })).status, 401);
  await f.login(); assert.equal((await f.request('/api/auth/session')).json.authenticated, true);
  assert.equal((await f.request('/api/health')).json.execution, 'request-driven'); assert.equal(called, 1);
  const logout = await f.request('/api/auth/logout', { method: 'POST', body: {} });
  assert.equal(logout.json.authenticated, false); assert.match(logout.headers.get('set-cookie'), /Expires=Thu, 01 Jan 1970/);
});

test('auth guard precedes JSON parsing and rejects cross-origin and invalid hosts', async (t) => {
  const f = await fixture(t); await f.login();
  assert.equal((await f.request('/api/agendas', { method: 'POST', raw: '{', headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal((await f.request('/api/agendas', { method: 'POST', raw: '{' })).status, 400);
  assert.equal((await f.request('/api/sessions', { headers: { host: 'evil.example' } })).status, 403);
  assert.equal((await f.request('/api/sessions', { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  const missing = await fixture(t, { config: { VTO_SESSION_SECRET: '' } });
  assert.equal((await missing.request('/api/sessions')).status, 503);
});

test('agenda create/start/advance follows one-model-step-per-request and metadata summaries', async (t) => {
  const f = await fixture(t); await f.login();
  const created = await f.request('/api/agendas', { method: 'POST', body: { topicIds: ['topic-1'], title: 'VTO', focus: 'Mkb' } });
  assert.equal(created.status, 201); const id = created.json.id;
  assert.equal(created.json.sessions[0].runStatus, 'idle'); assert.equal(f.integrations.calls.length, 0);
  assert.equal((await f.request('/api/agendas/' + id + '/start', { method: 'POST', body: {} })).status, 202);
  assert.equal(f.integrations.calls.length, 0);
  for (let index = 0; index < 7; index += 1) {
    const advanced = await f.request('/api/agendas/' + id + '/advance', { method: 'POST', body: {} });
    assert.equal(advanced.status, 200); assert.equal(f.integrations.calls.length, index + 1);
  }
  const saved = await f.request('/api/agendas/' + id);
  assert.equal(saved.json.runStatus, 'completed'); assert.equal(saved.json.sessions[0].turns.length, 6);
  const summaries = await f.request('/api/agendas?summary=1');
  assert.equal(summaries.json.agendas[0].sessions, undefined);
  assert.equal((await f.request('/api/sessions?summary=1')).json.sessions[0].topic, undefined);
});

test('busy advance returns the fresh Agenda directly with 202', async (t) => {
  const entered = Promise.withResolvers(), finish = Promise.withResolvers();
  const integrations = fakeCloudIntegrations(), generate = integrations.generateJson;
  integrations.generateJson = async (input) => { entered.resolve(); await finish.promise; return generate(input); };
  const f = await fixture(t, { integrations }); await f.login();
  const agenda = await f.store.createAgenda([cloudTopic()]); await f.app.locals.runner.startAgenda(agenda.id);
  const first = f.request('/api/agendas/' + agenda.id + '/advance', { method: 'POST', body: {} }); await entered.promise;
  const busy = await f.request('/api/agendas/' + agenda.id + '/advance', { method: 'POST', body: {} });
  assert.equal(busy.status, 202); assert.equal(busy.json.id, agenda.id); assert.ok(Array.isArray(busy.json.sessions));
  finish.resolve(); assert.equal((await first).status, 200);
});

test('deletion requires auth, blocks running/linked records, and atomically removes cancelled agendas', async (t) => {
  const f = await fixture(t); await f.login();
  const agenda = await f.store.createAgenda([cloudTopic()]);
  assert.equal((await f.request('/api/agendas/' + agenda.id, { method: 'DELETE', authenticated: false })).status, 401);
  assert.equal((await f.request('/api/sessions/' + agenda.sessionIds[0], { method: 'DELETE' })).status, 409);
  await f.app.locals.runner.startAgenda(agenda.id);
  assert.equal((await f.request('/api/agendas/' + agenda.id, { method: 'DELETE' })).status, 409);
  assert.equal((await f.request('/api/agendas/' + agenda.id + '/cancel', { method: 'POST', body: {} })).json.runStatus, 'cancelled');
  assert.equal((await f.request('/api/agendas/' + agenda.id, { method: 'DELETE' })).status, 204);
  assert.equal((await f.request('/api/sessions/' + agenda.sessionIds[0])).status, 404);
});

test('standalone sessions preserve review editing export and delete APIs', async (t) => {
  const f = await fixture(t); await f.login();
  const session = (await f.request('/api/sessions', { method: 'POST', body: { topicId: 'topic-1' } })).json;
  const path = '/api/sessions/' + session.id;
  assert.equal((await f.request(path, { method: 'PATCH', body: { status: 'reviewed' } })).status, 409);
  await f.request(path + '/debate', { method: 'POST', body: { question: 'Hoe toepassen?' } });
  for (let index = 0; index < 7; index += 1) await f.request(path + '/advance', { method: 'POST', body: {} });
  const saved = (await f.request(path)).json;
  assert.equal((await f.request(path, { method: 'PATCH', body: { status: 'reviewed' } })).json.status, 'reviewed');
  const edited = await f.request(path + '/actions/' + saved.actions[0].id, { method: 'PATCH', body: { owner: 'Reviewer', status: 'done' } });
  assert.equal(edited.json.status, 'draft'); assert.equal(edited.json.actions[0].owner, 'Reviewer');
  await f.request(path, { method: 'PATCH', body: { notes: '<script>not markup</script>' } });
  const exported = await f.request(path + '/export');
  assert.equal(exported.status, 200); assert.equal(exported.text.includes('<script>'), false); assert.match(exported.text, /Hoe toepassen/);
  assert.equal((await f.request(path, { method: 'DELETE' })).status, 204);
});

test('source failures and validation errors never create partial cloud agendas', async (t) => {
  const f = await fixture(t); await f.login();
  assert.equal((await f.request('/api/agendas', { method: 'POST', body: { topicIds: ['topic-1', 'missing'] } })).status, 404);
  assert.deepEqual(await f.store.listSessions(), []);
  assert.equal((await f.request('/api/topics?from=2026-02-30&to=2026-03-01')).status, 400);
  assert.equal((await f.request('/api/agendas', { method: 'POST', body: { topicIds: ['topic-1', 'topic-1'] } })).status, 400);
  f.integrations.listTopics = async () => { throw new Error('api-key=secret-cloud-error'); };
  const failed = await f.request('/api/topics'); assert.equal(failed.status, 503); assert.equal(failed.text.includes('secret-cloud'), false);
});

test('local cloud-app voice remains saved-turn-only and Vercel never starts a local worker', async (t) => {
  let calls = 0;
  const integrations = fakeCloudIntegrations({ synthesizeSpeech: async () => { calls += 1; return Buffer.from('ID3-test-audio'); } });
  const f = await fixture(t, { integrations }); await f.login();
  const session = await f.store.createSession(cloudTopic()), turnId = randomUUID();
  await f.store.mutateSession(session.id, (current) => current.turns.push({ id: turnId, agent: 'chair', text: 'Een opgeslagen bijdrage.', citations: [] }));
  const body = { sessionId: session.id, turnId };
  assert.equal((await f.request('/api/voice', { method: 'POST', body })).status, 200);
  assert.equal((await f.request('/api/voice', { method: 'POST', body: { ...body, text: 'Arbitrary' } })).status, 400);
  assert.equal(calls, 1);
  const cloud = await fixture(t, { integrations, config: { VERCEL: '1', VTO_PUBLIC_URL: 'https://vto.example.test' } }); await cloud.login();
  const cloudSession = await cloud.store.createSession(cloudTopic());
  await cloud.store.mutateSession(cloudSession.id, (current) => current.turns.push({ id: turnId, agent: 'chair', text: 'Een opgeslagen bijdrage.', citations: [] }));
  assert.equal((await cloud.request('/api/health')).json.voice.provider, 'cloud');
  assert.equal((await cloud.request('/api/voice', { method: 'POST', body: { sessionId: cloudSession.id, turnId } })).status, 503);
  assert.equal(calls, 1);
});
