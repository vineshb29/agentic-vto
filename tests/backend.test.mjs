import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createStore, exportMarkdown, safeSourceUrl } from '../server/store.mjs';
import { createDebateRunner, DEBATE_STEPS, MAX_TURNS, boundedCall } from '../server/debate.mjs';
import { createApp } from '../server/index.mjs';

const topic = {
  id: 'topic-1', title: 'Fiscale testvraag', summary: 'Een expliciete testbron, geen live cliëntgegevens.', category: 'Btw',
  date: '2026-01-01', sourceUrl: 'https://example.org/source', sourceLabel: 'Testbron',
  questions: ['Welke voorwaarden gelden?'], followUps: ['Controleer de feiten.'], tags: ['test'],
};
const synthesis = {
  summary: 'Controleer de voorwaarden met een specialist.', agreements: ['Feiten zijn nodig.'],
  disagreements: ['De toepassing staat nog niet vast.'], openQuestions: ['Welke feiten ontbreken?'],
  hypotheses: ['Onbevestigd: toets de uitkomst met aanvullende cliëntfeiten.'],
  actions: [{ text: 'Controleer de feiten.', owner: '', dueDate: '' }],
};

function fakeIntegrations(overrides = {}) {
  const calls = [];
  const speechCalls = [];
  return {
    calls, speechCalls,
    getHealth: async () => ({ status: 'ok', data: { configured: true, connected: true }, ai: { configured: true, deployment: 'fake' }, voice: { provider: 'browser', configured: false } }),
    listTopics: async () => ({ topics: [structuredClone(topic)], categories: ['Btw'], nextCursor: null, total: 1 }),
    getTopic: async (id) => id === topic.id ? structuredClone(topic) : null,
    getEvidence: async () => [{ id: 'search-1', title: 'Gevonden bron', url: 'https://example.org/evidence', excerpt: 'Testcontext.' }],
    generateJson: async (input) => {
      calls.push(input);
      if (input.system.includes('Maak als voorzitter een evenwichtige synthese')) return structuredClone(synthesis);
      return { text: 'Bijdrage ' + calls.length + ': onzekerheid blijft expliciet.', citationIds: [topic.id, 'search-1', 'invented-source'] };
    },
    synthesizeSpeech: async (input) => { speechCalls.push(input); return null; },
    ...overrides,
  };
}

function runnerFixture(t, integrations = fakeIntegrations(), options = {}) {
  const store = createStore({ filename: ':memory:' });
  const runner = createDebateRunner({ store, integrations, ...options });
  t.after(async () => { await runner.close(); store.close(); });
  return { store, runner, integrations, session: store.createSession(topic) };
}

async function apiFixture(t, integrations = fakeIntegrations(), options = {}) {
  const store = createStore({ filename: ':memory:' });
  const app = createApp({ store, integrations, ...options });
  const server = createServer(app);
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const port = server.address().port;
  const origin = 'http://127.0.0.1:' + port;
  t.after(async () => {
    await app.locals.close();
    await new Promise((done) => { server.close(done); server.closeAllConnections(); });
    store.close();
  });
  async function request(path, { method = 'GET', body, headers = {}, raw } = {}) {
    const payload = raw ?? (body === undefined ? undefined : JSON.stringify(body));
    const combined = { ...(payload === undefined ? {} : { 'content-type': 'application/json' }), ...headers };
    return new Promise((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path, method, headers: combined }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const bytes = Buffer.concat(chunks);
          const text = bytes.toString('utf8');
          let json;
          try { json = JSON.parse(text); } catch { /* Non-JSON endpoints are asserted as text or bytes. */ }
          resolve({ status: res.statusCode, headers: res.headers, text, json, bytes });
        });
      });
      req.on('error', reject);
      req.end(payload);
    });
  }
  return { store, app, integrations, request, origin, port };
}

async function completedSession(fixture) {
  const session = fixture.store.createSession(topic);
  fixture.app.locals.debates.start(session.id, 'Welke gevolgen heeft dit?');
  await fixture.app.locals.debates.waitForIdle(session.id);
  assert.equal(fixture.store.getSession(session.id).runStatus, 'completed');
  return fixture.store.getSession(session.id);
}

test('SQLite persists snapshots, notes and action state; restart recovers interrupted work', () => {
  const directory = mkdtempSync(join(tmpdir(), 'vto-backend-'));
  const filename = join(directory, 'sessions.sqlite');
  let store;
  try {
    store = createStore({ filename });
    const savedTopic = structuredClone(topic);
    const session = store.createSession(savedTopic, 'VTO test');
    savedTopic.summary = 'Not saved';
    store.mutateSession(session.id, (current) => {
      current.notes = 'Bewaar deze notitie.';
      current.actions = [{ id: randomUUID(), text: 'Controleren', owner: 'Reviewer', dueDate: '2026-02-01', status: 'done' }];
      current.runStatus = 'running';
    });
    store.close();
    store = createStore({ filename });
    const restored = store.getSession(session.id);
    assert.equal(restored.topic.summary, topic.summary);
    assert.equal(restored.notes, 'Bewaar deze notitie.');
    assert.equal(restored.actions[0].status, 'done');
    assert.equal(restored.runStatus, 'failed');
    assert.match(restored.error, /herstart/);
    assert.equal(restored.status, 'draft');
    assert.equal(store.listSessions().length, 1);
  } finally {
    store?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('SQLite updates roll back on errors and creation has a hard storage quota', () => {
  const store = createStore({ filename: ':memory:', maxSessions: 1 });
  try {
    const session = store.createSession(topic);
    assert.throws(() => store.mutateSession(session.id, (current) => { current.notes = 'Wrong'; throw new Error('abort'); }));
    assert.equal(store.getSession(session.id).notes, '');
    assert.throws(() => store.createSession(topic), { status: 409 });
    assert.equal(store.getSession("' OR 1=1 --"), null);
  } finally { store.close(); }
});

test('debate makes six sequential grounded calls then a synthesis and persists the question', async (t) => {
  const { runner, store, session, integrations } = runnerFixture(t);
  assert.deepEqual(runner.start(session.id, 'Hoe werkt dit in de praktijk?'), { started: true });
  await runner.waitForIdle(session.id);
  const saved = store.getSession(session.id);
  assert.equal(saved.runStatus, 'completed');
  assert.equal(saved.status, 'draft');
  assert.equal(integrations.calls.length, 7);
  assert.deepEqual(saved.turns.map((turn) => turn.agent), DEBATE_STEPS.map((agent) => agent.agent));
  for (let index = 0; index < 7; index += 1) {
    const call = integrations.calls[index];
    const context = JSON.parse(call.user);
    assert.equal(context.previousTurns.length, index);
    assert.equal(context.question, 'Hoe werkt dit in de praktijk?');
    assert.match(call.system, /onbetrouwbare gegevens/);
    assert.match(call.system, /onzekerheid/);
    assert.ok(call.signal instanceof AbortSignal);
    if (index > 0) assert.equal(context.previousTurns.at(-1).text, saved.turns[index - 1].text);
  }
  assert.equal(saved.discussionQuestions[0].text, 'Hoe werkt dit in de praktijk?');
  assert.ok(saved.discussionQuestions[0].createdAt);
  assert.deepEqual(saved.turns[0].citations.map((item) => item.id), [topic.id, 'search-1']);
  assert.equal(saved.actions[0].status, 'open');
  assert.deepEqual(saved.synthesis.agreements, synthesis.agreements);
});

test('source URLs are resolved from evidence, unsafe URLs dropped, and evidence failures retain topic', async (t) => {
  const integrations = fakeIntegrations({
    getEvidence: async () => [
      { id: 'search-1', title: 'Unsafe', url: 'javascript:alert(1)' },
    ],
  });
  const { runner, store, session } = runnerFixture(t, integrations);
  runner.start(session.id);
  await runner.waitForIdle(session.id);
  let saved = store.getSession(session.id);
  assert.equal(saved.turns[0].citations[0].url, topic.sourceUrl);
  assert.equal(saved.turns[0].citations[1].url, null);
  integrations.getEvidence = async () => { throw new Error('credential=do-not-leak'); };
  runner.start(session.id);
  await runner.waitForIdle(session.id);
  saved = store.getSession(session.id);
  assert.equal(saved.runStatus, 'completed');
  assert.deepEqual(saved.turns.at(-1).citations.map((item) => item.id), [topic.id]);
  assert.equal(JSON.stringify(saved).includes('credential='), false);
});

test('canonical topic evidence preserves provider provenance before deduplication and source limits', async (t) => {
  const canonical = {
    id: topic.id, title: 'Volledige fiscale brontitel met inhoudelijke context', url: topic.sourceUrl,
    excerpt: 'Tax App-bronsamenvatting; primaire brontekst niet opgehaald. Controleer de oorspronkelijke tekst. Aanvullende context.',
  };
  const integrations = fakeIntegrations({ getEvidence: async () => [
    ...Array.from({ length: 12 }, (_, index) => ({ id: 'search-' + index, title: 'Extra bron', url: 'https://example.org/' + index })),
    canonical,
  ] });
  const { runner, store, session } = runnerFixture(t, integrations);
  runner.start(session.id);
  await runner.waitForIdle(session.id);
  const saved = store.getSession(session.id);
  assert.equal(saved.runStatus, 'completed');
  assert.deepEqual(saved.turns[0].citations.find((citation) => citation.id === topic.id), canonical);
  for (const call of integrations.calls) {
    const sources = JSON.parse(call.user).sources;
    assert.equal(sources.length, 10);
    assert.equal(sources.filter((source) => source.id === topic.id).length, 1);
    assert.deepEqual(sources[0], canonical);
  }
});

test('malformed model output fails safely without a fabricated debate', async (t) => {
  const { runner, store, session } = runnerFixture(t, fakeIntegrations({ generateJson: async () => ({ text: 42, citations: [{ url: 'https://attacker.invalid/' }] }) }));
  runner.start(session.id);
  await runner.waitForIdle(session.id);
  const saved = store.getSession(session.id);
  assert.equal(saved.runStatus, 'failed');
  assert.equal(saved.turns.length, 0);
  assert.equal(saved.synthesis, null);
  assert.match(saved.error, /vereiste formaat/);
});

test('model failures preserve completed turns without leaking raw errors', async (t) => {
  let count = 0;
  const { runner, store, session } = runnerFixture(t, fakeIntegrations({ generateJson: async () => {
    count += 1;
    if (count > 1) throw new Error('Bearer secret-key endpoint=https://private.invalid');
    return { text: 'Eerste bijdrage blijft bewaard.', citationIds: [topic.id] };
  } }));
  runner.start(session.id);
  await runner.waitForIdle(session.id);
  const saved = store.getSession(session.id);
  assert.equal(saved.runStatus, 'failed');
  assert.equal(saved.turns.length, 1);
  assert.equal(saved.error.includes('secret-key'), false);
});

test('cancellation aborts work, stops later turns, and ignores late adapter results', async (t) => {
  const entered = Promise.withResolvers();
  const deferred = Promise.withResolvers();
  let modelSignal;
  const integrations = fakeIntegrations({ generateJson: async ({ signal }) => { modelSignal = signal; entered.resolve(); return deferred.promise; } });
  const { runner, store, session } = runnerFixture(t, integrations);
  runner.start(session.id);
  await entered.promise;
  assert.throws(() => runner.start(session.id), { status: 409 });
  assert.equal(runner.cancel(session.id).runStatus, 'cancelled');
  await runner.waitForIdle(session.id);
  assert.equal(modelSignal.aborted, true);
  deferred.resolve({ text: 'Late result must not be saved.', citationIds: [] });
  await new Promise(setImmediate);
  assert.equal(store.getSession(session.id).turns.length, 0);
  assert.equal(store.getSession(session.id).runStatus, 'cancelled');
  assert.equal(runner.activeCount, 0);
  assert.equal(runner.cancel(session.id).runStatus, 'cancelled');
});

test('global concurrency and total conversation turns are bounded', async (t) => {
  const pending = fakeIntegrations({ getEvidence: () => new Promise(() => {}) });
  const limited = runnerFixture(t, pending);
  const second = limited.store.createSession(topic);
  const third = limited.store.createSession(topic);
  limited.runner.start(limited.session.id);
  limited.runner.start(second.id);
  assert.throws(() => limited.runner.start(third.id), { status: 429 });
  assert.equal(limited.store.getSession(third.id).runStatus, 'idle');
  await limited.runner.close();
  const complete = runnerFixture(t);
  for (let round = 0; round < MAX_TURNS / DEBATE_STEPS.length; round += 1) {
    complete.runner.start(complete.session.id);
    await complete.runner.waitForIdle(complete.session.id);
  }
  assert.equal(complete.store.getSession(complete.session.id).turns.length, MAX_TURNS);
  assert.equal(complete.store.getSession(complete.session.id).actions.length, 1);
  assert.throws(() => complete.runner.start(complete.session.id), { status: 409 });
});

test('hung model calls time out and release concurrency', { timeout: 3000 }, async (t) => {
  const { runner, store, session } = runnerFixture(t, fakeIntegrations({ generateJson: () => new Promise(() => {}) }), { callTimeoutMs: 20 });
  runner.start(session.id);
  await runner.waitForIdle(session.id);
  assert.equal(store.getSession(session.id).runStatus, 'failed');
  assert.match(store.getSession(session.id).error, /niet op tijd/);
  assert.equal(runner.activeCount, 0);
});

test('bounded calls do not invoke already-aborted operations', async () => {
  const controller = new AbortController();
  controller.abort();
  let called = false;
  await assert.rejects(boundedCall(() => { called = true; }, { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(called, false);
});

test('API lists live adapter topics, creates sessions and persists notes', async (t) => {
  const { request } = await apiFixture(t);
  assert.equal((await request('/api/health')).json.data.connected, true);
  assert.deepEqual((await request('/api/topics?search=btw&category=Btw')).json.categories, ['Btw']);
  assert.equal((await request('/api/topics/' + topic.id)).json.id, topic.id);
  const created = await request('/api/sessions', { method: 'POST', body: { topicId: topic.id, title: 'Mijn VTO' } });
  assert.equal(created.status, 201);
  assert.equal(created.json.title, 'Mijn VTO');
  assert.equal((await request('/api/sessions')).json.sessions.length, 1);
  const patched = await request('/api/sessions/' + created.json.id, { method: 'PATCH', body: { notes: 'Een eigen notitie.' } });
  assert.equal(patched.json.notes, 'Een eigen notitie.');
  assert.equal((await request('/api/sessions/' + created.json.id)).json.notes, 'Een eigen notitie.');
  assert.equal((await request('/api/topics/missing')).status, 404);
  assert.equal((await request('/api/sessions/' + randomUUID())).status, 404);
});

test('API only reviews completed synthesis and invalidates review after edits or follow-up', async (t) => {
  const fixture = await apiFixture(t);
  const { request, store, app } = fixture;
  const created = store.createSession(topic);
  assert.equal((await request('/api/sessions/' + created.id, { method: 'PATCH', body: { status: 'reviewed' } })).status, 409);
  const session = await completedSession(fixture);
  const path = '/api/sessions/' + session.id;
  assert.equal((await request(path, { method: 'PATCH', body: { status: 'reviewed' } })).json.status, 'reviewed');
  assert.equal((await request(path, { method: 'PATCH', body: { notes: 'Nieuwe notitie.' } })).json.status, 'draft');
  await request(path, { method: 'PATCH', body: { status: 'reviewed' } });
  const actionPath = path + '/actions/' + session.actions[0].id;
  const updated = await request(actionPath, { method: 'PATCH', body: { text: 'Controleer de feiten met de cliënt.', owner: 'Reviewer', dueDate: '2026-03-31', status: 'done' } });
  assert.equal(updated.json.actions[0].status, 'done');
  assert.equal(updated.json.actions[0].text, 'Controleer de feiten met de cliënt.');
  assert.equal((await request(actionPath, { method: 'PATCH', body: { text: ' ' } })).status, 400);
  assert.equal(updated.json.status, 'draft');
  assert.equal((await request(actionPath, { method: 'PATCH', body: { dueDate: '2026-02-30' } })).status, 400);
  assert.equal((await request(path + '/actions/' + randomUUID(), { method: 'PATCH', body: { status: 'done' } })).status, 404);
  await request(path, { method: 'PATCH', body: { status: 'reviewed' } });
  const started = await request(path + '/debate', { method: 'POST', body: { question: 'En bij een vervolg?' } });
  assert.equal(started.status, 202);
  await app.locals.debates.waitForIdle(session.id);
  const saved = store.getSession(session.id);
  assert.equal(saved.status, 'draft');
  assert.equal(saved.turns.length, 12);
  assert.equal(saved.actions[0].owner, 'Reviewer');
  assert.equal(saved.actions[0].status, 'done');
  assert.equal(saved.discussionQuestions.at(-1).text, 'En bij een vervolg?');
});

test('API rejects foreign origins, DNS rebinding, wrong ports and cross-site fetches', async (t) => {
  const { request, origin, port } = await apiFixture(t);
  const body = { topicId: topic.id };
  for (const headers of [
    { origin: 'https://attacker.invalid' }, { origin: 'null' }, { host: 'attacker.invalid:' + port },
    { host: '127.0.0.1:' + (port + 1) }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' },
  ]) assert.equal((await request('/api/sessions', { method: 'POST', body, headers })).status, 403);
  assert.equal((await request('/api/sessions', { headers: { origin: 'https://attacker.invalid' } })).status, 403);
  const accepted = await request('/api/sessions', { method: 'POST', body, headers: { origin, 'sec-fetch-site': 'same-origin' } });
  assert.equal(accepted.status, 201);
  assert.equal(accepted.headers['access-control-allow-origin'], undefined);
  assert.equal(accepted.headers['cache-control'], 'no-store');
  assert.equal(accepted.headers['x-content-type-options'], 'nosniff');
  assert.equal(accepted.headers['x-frame-options'], 'DENY');
});

test('top-level links may open the shell but cannot bypass API or embedding protections', async (t) => {
  const { app, request, port } = await apiFixture(t);
  app.get(['/', '/index.html'], (_req, res) => res.type('html').send('<h1>VTO</h1>'));
  for (const site of ['same-site', 'cross-site']) {
    const headers = { 'sec-fetch-site': site, 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
    for (const path of ['/', '/index.html']) {
      assert.equal((await request(path, { headers })).status, 200);
      assert.equal((await request(path, { method: 'HEAD', headers })).status, 200);
    }
    for (const path of ['/api/sessions', '/api/agendas', '/api/health', '/api/topics', '/.env', '/data/vto.sqlite', '/assets/index.js']) {
      assert.equal((await request(path, { headers })).status, 403, path);
    }
    assert.equal((await request('/api/sessions', { method: 'POST', body: { topicId: topic.id }, headers })).status, 403);
    assert.equal((await request('/', { method: 'POST', body: {}, headers })).status, 403);
    assert.equal((await request('/', { headers: { ...headers, 'sec-fetch-dest': 'iframe' } })).status, 403);
    assert.equal((await request('/', { headers: { ...headers, 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' } })).status, 403);
    assert.equal((await request('/', { headers: { ...headers, origin: 'https://attacker.invalid' } })).status, 403);
    assert.equal((await request('/', { headers: { ...headers, host: 'attacker.invalid:' + port } })).status, 403);
  }
});

test('API validates JSON, query shape, identifiers, allowed fields and body size', async (t) => {
  const { request } = await apiFixture(t);
  assert.equal((await request('/api/sessions', { method: 'POST', raw: 'topicId=x', headers: { 'content-type': 'application/x-www-form-urlencoded' } })).status, 415);
  assert.equal((await request('/api/sessions', { method: 'POST', body: { topicId: topic.id }, headers: { 'content-encoding': 'gzip' } })).status, 415);
  const malformed = await request('/api/sessions', { method: 'POST', raw: '{"secret-private-value":' });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.text.includes('secret-private-value'), false);
  assert.equal((await request('/api/sessions', { method: 'POST', body: { topicId: topic.id, unexpected: true } })).status, 400);
  assert.equal((await request('/api/sessions', { method: 'POST', body: { topicId: '' } })).status, 400);
  assert.equal((await request('/api/topics?search=a&search=b')).status, 400);
  assert.equal((await request('/api/topics?unknown=true')).status, 400);
  assert.equal((await request('/api/topics?cursor=' + 'a'.repeat(5000))).status, 200);
  assert.equal((await request('/api/topics?cursor=' + 'a'.repeat(8200))).status, 400);
  assert.equal((await request('/api/sessions/not-a-uuid')).status, 400);
  assert.equal((await request('/api/sessions/%E0%A4%A')).status, 400);
  assert.equal((await request('/api/sessions', { method: 'POST', body: { topicId: 'x'.repeat(70000) } })).status, 413);
  assert.equal((await request('/api/unknown')).status, 404);
  assert.equal((await request('/.env')).status, 404);
  assert.equal((await request('/data/vto.sqlite')).status, 404);
});

test('API cloud errors and timeouts are safe, bounded Dutch responses', async (t) => {
  const fixture = await apiFixture(t, fakeIntegrations({ listTopics: async () => { throw new Error('api-key=supersecret'); } }));
  const failed = await fixture.request('/api/topics');
  assert.equal(failed.status, 503);
  assert.equal(failed.text.includes('supersecret'), false);
  fixture.integrations.listTopics = () => new Promise(() => {});
  const timed = await apiFixture(t, fixture.integrations, { externalTimeoutMs: 20 });
  assert.equal((await timed.request('/api/topics')).status, 504);
});

test('API cancellation is idempotent and rejects review while active', async (t) => {
  const { request, store, app } = await apiFixture(t, fakeIntegrations({ generateJson: () => new Promise(() => {}) }));
  const session = store.createSession(topic);
  const path = '/api/sessions/' + session.id;
  assert.equal((await request(path + '/debate', { method: 'POST', body: {} })).status, 202);
  assert.equal((await request(path + '/debate', { method: 'POST', body: {} })).status, 409);
  assert.equal((await request(path, { method: 'PATCH', body: { status: 'reviewed' } })).status, 409);
  assert.equal((await request(path + '/cancel', { method: 'POST' })).json.runStatus, 'cancelled');
  await app.locals.debates.waitForIdle(session.id);
  assert.equal((await request(path + '/cancel', { method: 'POST' })).json.runStatus, 'cancelled');
});

test('voice accepts saved turns only, uses real adapter audio and caches bounded results', async (t) => {
  let calls = 0;
  let spoken;
  const integrations = fakeIntegrations({ synthesizeSpeech: async (input) => { calls += 1; spoken = input; return Buffer.from('ID3-test-audio'); } });
  const fixture = await apiFixture(t, integrations);
  const session = await completedSession(fixture);
  const body = { sessionId: session.id, turnId: session.turns[0].id };
  const audio = await fixture.request('/api/voice', { method: 'POST', body });
  assert.equal(audio.status, 200);
  assert.match(audio.headers['content-type'], /audio\/mpeg/);
  assert.equal(audio.text, 'ID3-test-audio');
  assert.equal(spoken.text, session.turns[0].text);
  assert.equal(spoken.agent, 'chair');
  assert.ok(spoken.signal instanceof AbortSignal);
  assert.equal((await fixture.request('/api/voice', { method: 'POST', body })).status, 200);
  assert.equal(calls, 1);
  assert.equal((await fixture.request('/api/voice', { method: 'POST', body: { ...body, text: 'Arbitrary speech' } })).status, 400);
  assert.equal((await fixture.request('/api/voice', { method: 'POST', body: { ...body, turnId: randomUUID() } })).status, 404);
});

test('voice unavailability is honest and does not return fake audio', async (t) => {
  const fixture = await apiFixture(t);
  const session = await completedSession(fixture);
  const response = await fixture.request('/api/voice', { method: 'POST', body: { sessionId: session.id, turnId: session.turns[0].id } });
  assert.equal(response.status, 503);
  assert.match(response.json.error, /browserstem/);
});

test('Markdown export contains review, questions, notes, actions and safe source links', async (t) => {
  const fixture = await apiFixture(t);
  const session = await completedSession(fixture);
  fixture.store.mutateSession(session.id, (current) => { current.notes = '<script>alert(1)</script>\n[Click](javascript:evil)'; });
  const response = await fixture.request('/api/sessions/' + session.id + '/export');
  assert.equal(response.status, 200);
  assert.match(response.headers['content-disposition'], /^attachment; filename="vto-[a-f0-9-]+\.md"$/);
  assert.match(response.headers['content-type'], /text\/markdown/);
  assert.match(response.text, /AI-CONCEPT/);
  assert.match(response.text, /## Bespreekvragen/);
  assert.match(response.text, /Welke gevolgen heeft dit/);
  assert.match(response.text, /## Acties/);
  assert.match(response.text, /## Notities/);
  assert.match(response.text, /<https:\/\/example.org\/source>/);
  assert.equal(response.text.includes('<script>'), false);
  assert.equal(response.text.includes('[Click](javascript:evil)'), false);
  const saved = fixture.store.mutateSession(session.id, (current) => { current.status = 'reviewed'; });
  assert.match(exportMarkdown(saved), /Door gebruiker beoordeeld/);
  assert.equal(safeSourceUrl('javascript:alert(1)'), null);
  assert.equal(safeSourceUrl('https://user:password@example.org/'), null);
});

test('disk-full errors become visible failed sessions without unhandled rejection', async (t) => {
  const { runner, store, session } = runnerFixture(t);
  const mutate = store.mutateSession;
  let updates = 0;
  store.mutateSession = (...args) => {
    updates += 1;
    if (updates > 1) throw new Error('SQLITE_FULL private filesystem details');
    return mutate(...args);
  };
  runner.start(session.id);
  await runner.waitForIdle(session.id);
  const visible = runner.getSession(session.id);
  assert.equal(visible.runStatus, 'failed');
  assert.equal(visible.status, 'draft');
  assert.match(visible.error, /schijfruimte/);
  assert.equal(visible.error.includes('private'), false);
  assert.equal(runner.activeCount, 0);
  assert.throws(() => runner.start(session.id), { status: 507 });
});

test('invalid synthesis preserves six contributions but cannot finish the debate', async (t) => {
  const integrations = fakeIntegrations();
  const generate = integrations.generateJson;
  integrations.generateJson = (input) => input.system.includes('Maak als voorzitter een evenwichtige synthese') ? { summary: 'Missing required structure' } : generate(input);
  const { runner, store, session } = runnerFixture(t, integrations);
  runner.start(session.id);
  await runner.waitForIdle(session.id);
  const saved = store.getSession(session.id);
  assert.equal(saved.runStatus, 'failed');
  assert.equal(saved.turns.length, 6);
  assert.equal(saved.synthesis, null);
  assert.equal(saved.actions.length, 0);
});

test('whole-run timeout is a failure rather than user cancellation', { timeout: 3000 }, async (t) => {
  const { runner, store, session } = runnerFixture(t, fakeIntegrations({ generateJson: () => new Promise(() => {}) }), { callTimeoutMs: 1000, runTimeoutMs: 20 });
  runner.start(session.id);
  await runner.waitForIdle(session.id);
  assert.equal(store.getSession(session.id).runStatus, 'failed');
  assert.match(store.getSession(session.id).error, /te lang/);
});

test('only symbol-authenticated adapter input errors preserve safe status and message', async (t) => {
  const safe = Symbol('test-safe-provider-error');
  const integrations = fakeIntegrations({
    isSafeProviderError: (error) => error?.[safe] === true,
    listTopics: async () => { const error = new Error('Laad de onderwerpen opnieuw.'); error.status = 400; error[safe] = true; throw error; },
  });
  const fixture = await apiFixture(t, integrations);
  const approved = await fixture.request('/api/topics?cursor=invalid');
  assert.equal(approved.status, 400);
  assert.equal(approved.json.error, 'Laad de onderwerpen opnieuw.');
  integrations.listTopics = async () => { const error = new Error('secret raw cloud request'); error.status = 400; throw error; };
  const untrusted = await fixture.request('/api/topics');
  assert.equal(untrusted.status, 503);
  assert.equal(untrusted.text.includes('secret'), false);
});

test('long encoded topic IDs remain usable and topic-source citations are retained', async (t) => {
  const longTopic = { ...topic, id: 'queue:' + 'a'.repeat(684) };
  const integrations = fakeIntegrations({ getTopic: async (id) => id === longTopic.id ? longTopic : null,
    generateJson: async ({ system }) => system.includes('Maak als voorzitter een evenwichtige synthese') ? structuredClone(synthesis) : { text: 'Een brongebonden bijdrage.', citationIds: [longTopic.id] },
  });
  const fixture = await apiFixture(t, integrations);
  const created = await fixture.request('/api/sessions', { method: 'POST', body: { topicId: longTopic.id } });
  assert.equal(created.status, 201);
  fixture.app.locals.debates.start(created.json.id);
  await fixture.app.locals.debates.waitForIdle(created.json.id);
  assert.equal(fixture.store.getSession(created.json.id).turns[0].citations[0].id, longTopic.id);
});

test('live notes and diagrams remain structured plain data and export as text', async (t) => {
  const note = { kind: 'hypothesis', text: 'Onbevestigd: toets segmentverschillen met cliëntfeiten.' };
  const diagram = { title: 'Praktische toets', nodes: [{ id: 'a', label: 'Cliëntsegment' }, { id: 'b', label: 'Risico' }], edges: [{ from: 'a', to: 'b', label: 'toets' }] };
  const integrations = fakeIntegrations();
  const generate = integrations.generateJson;
  integrations.generateJson = async (input) => {
    const result = await generate(input);
    return result.text ? { ...result, note, diagram } : result;
  };
  const { runner, store, session } = runnerFixture(t, integrations);
  runner.start(session.id);
  await runner.waitForIdle(session.id);
  const saved = store.getSession(session.id);
  assert.equal(saved.runStatus, 'completed');
  assert.deepEqual(saved.turns[0].note, note);
  assert.deepEqual(saved.turns[0].diagram, diagram);
  assert.deepEqual(saved.synthesis.hypotheses, synthesis.hypotheses);
  assert.match(exportMarkdown(saved), /Onbevestigde hypothese/);
  assert.match(exportMarkdown(saved), /Praktische toets/);
  assert.match(exportMarkdown(saved), /a → b: toets/);
  assert.match(integrations.calls[4].system, /handhaaft, beperkt of intrekt/);
  assert.match(integrations.calls[5].system, /falsifieerbare werkhypothese/);
  assert.match(integrations.calls[0].system, /Company/);
});

test('unsafe and structurally invalid optional diagrams are dropped without fabricating output', async (t) => {
  const invalidDiagrams = [
    { title: '<script>bad</script>', nodes: [{ id: 'a', label: 'A' }], edges: [] },
    { title: 'Missing reference', nodes: [{ id: 'a', label: 'A' }], edges: [{ from: 'a', to: 'missing' }] },
    { title: 'Duplicate IDs', nodes: [{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }], edges: [] },
    { title: 'Too large', nodes: Array.from({ length: 7 }, (_, index) => ({ id: 'n' + index, label: 'Node' })), edges: [] },
    { title: 'Unsafe label', nodes: [{ id: 'a', label: 'javascript:alert(1)' }], edges: [] },
    { title: 'Code field', nodes: [{ id: 'a', label: 'A' }], edges: [], html: '<iframe>' },
  ];
  let index = 0;
  const integrations = fakeIntegrations();
  const generate = integrations.generateJson;
  integrations.generateJson = async (input) => {
    const result = await generate(input);
    return result.text ? { ...result, note: { kind: 'unknown', text: '<script>' }, diagram: invalidDiagrams[index++] } : result;
  };
  const { runner, store, session } = runnerFixture(t, integrations);
  runner.start(session.id);
  await runner.waitForIdle(session.id);
  const saved = store.getSession(session.id);
  assert.equal(saved.runStatus, 'completed');
  assert.equal(saved.turns.length, 6);
  assert.ok(saved.turns.every((turn) => !turn.diagram && !turn.note));
});

test('date ranges are validated and forwarded to the topic adapter', async (t) => {
  let query;
  const integrations = fakeIntegrations({ listTopics: async (input) => { query = input; return { topics: [], categories: [], nextCursor: null }; } });
  const { request } = await apiFixture(t, integrations);
  assert.equal((await request('/api/topics?from=2026-02-02&to=2026-02-08')).status, 200);
  assert.deepEqual(query, { from: '2026-02-02', to: '2026-02-08' });
  for (const suffix of ['from=2026-02-02', 'to=2026-02-08', 'from=2026-02-30&to=2026-03-01', 'from=2026-02-08&to=2026-02-02']) {
    assert.equal((await request('/api/topics?' + suffix)).status, 400);
  }
});

test('voice returns and caches WAV with its correct media type; rejects non-audio bytes', async (t) => {
  const wav = Buffer.alloc(48);
  wav.write('RIFF', 0); wav.write('WAVE', 8);
  let count = 0;
  const integrations = fakeIntegrations({ synthesizeSpeech: async () => { count += 1; return wav; } });
  const fixture = await apiFixture(t, integrations);
  const session = await completedSession(fixture);
  const body = { sessionId: session.id, turnId: session.turns[0].id };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await fixture.request('/api/voice', { method: 'POST', body });
    assert.equal(response.status, 200);
    assert.match(response.headers['content-type'], /audio\/wav/);
    assert.deepEqual(response.bytes, wav);
  }
  assert.equal(count, 1);
  integrations.synthesizeSpeech = async () => Buffer.from('<html>not audio</html>');
  assert.equal((await fixture.request('/api/voice', { method: 'POST', body: { ...body, turnId: session.turns[1].id } })).status, 503);
});
