import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../server/store.mjs';
import { createApp } from '../server/index.mjs';

const topics = Array.from({ length: 7 }, (_, index) => ({
  id: 'topic-' + (index + 1), title: 'Testonderwerp ' + (index + 1), summary: 'Brongebonden testgegevens, geen cliëntinformatie.',
  category: 'Btw', date: '2026-03-02', sourceUrl: 'https://example.org/' + index, sourceLabel: 'Testbron', questions: [], followUps: [], tags: [],
}));
const synthesis = { summary: 'Onbevestigde testinterpretatie.', agreements: ['Controleer de feiten.'], disagreements: [],
  openQuestions: ['Welk segment heeft dit risico?'], hypotheses: ['Onbevestigd: vergelijk de toepassing per cliëntsegment.'], actions: [] };

function adapters(overrides = {}) {
  const calls = [];
  return {
    calls,
    getTopic: async (id) => structuredClone(topics.find((topic) => topic.id === id) || null),
    getEvidence: async (topic) => [{ id: topic.id, title: topic.title, url: topic.sourceUrl, excerpt: 'Primaire bron niet geverifieerd.' }],
    generateJson: async (input) => {
      calls.push(input);
      if (input.system.includes('Maak als voorzitter een evenwichtige synthese')) return structuredClone(synthesis);
      const context = JSON.parse(input.user);
      return { text: 'Onderzoek de risico’s en de bronbasis.', citationIds: context.sources.map((source) => source.id), note: { kind: 'question', text: 'Welke cliëntfeiten ontbreken?' } };
    },
    ...overrides,
  };
}

async function fixture(t, integrations = adapters(), { maxSessions = 100, debateOptions = {} } = {}) {
  const store = createStore({ filename: ':memory:', maxSessions });
  const app = createApp({ store, integrations, debateOptions });
  const server = createServer(app);
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const base = 'http://127.0.0.1:' + server.address().port;
  t.after(async () => {
    await app.locals.close();
    await new Promise((done) => { server.close(done); server.closeAllConnections(); });
    store.close();
  });
  async function request(path, { method = 'GET', body, headers = {} } = {}) {
    const response = await fetch(base + path, { method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }
  async function create(topicIds = [topics[0].id, topics[1].id], extra = {}) {
    const response = await request('/api/agendas', { method: 'POST', body: { topicIds, ...extra } });
    assert.equal(response.status, 201);
    return response.body;
  }
  return { store, app, integrations, request, create };
}

test('agenda creation is ordered, atomic, persistent and performs no generation', async (t) => {
  const f = await fixture(t);
  const existing = f.store.createSession(topics[6], 'Bestaand overleg');
  const agenda = await f.create([topics[1].id, topics[0].id], { title: 'Weekagenda', focus: 'Welke risico’s raken het mkb?' });
  assert.equal(agenda.runStatus, 'idle');
  assert.equal(agenda.currentIndex, 0);
  assert.equal(agenda.title, 'Weekagenda');
  assert.equal(agenda.focus, 'Welke risico’s raken het mkb?');
  assert.deepEqual(agenda.sessions.map((session) => session.topic.id), [topics[1].id, topics[0].id]);
  assert.deepEqual(agenda.sessionIds, agenda.sessions.map((session) => session.id));
  assert.ok(agenda.sessions.every((session) => session.runStatus === 'idle' && session.turns.length === 0));
  assert.equal(f.integrations.calls.length, 0);
  assert.equal(f.store.getSession(existing.id).title, 'Bestaand overleg');
  assert.equal((await f.request('/api/agendas')).body.agendas[0].id, agenda.id);
  assert.deepEqual((await f.request('/api/agendas/' + agenda.id)).body, agenda);
});

test('one Start executes topics strictly sequentially and embeds live notes and related evidence', async (t) => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const integrations = adapters();
  const generate = integrations.generateJson;
  let first = true;
  integrations.generateJson = async (input) => {
    if (first) { first = false; entered.resolve(); await release.promise; }
    return generate(input);
  };
  const f = await fixture(t, integrations);
  const agenda = await f.create(undefined, { focus: 'Zoek toetsbare verbanden.' });
  assert.deepEqual(await f.request('/api/agendas/' + agenda.id + '/start', { method: 'POST', body: {} }), { status: 202, body: { started: true } });
  await entered.promise;
  const running = (await f.request('/api/agendas/' + agenda.id)).body;
  assert.equal(running.runStatus, 'running');
  assert.equal(running.currentIndex, 0);
  assert.equal(running.sessions[0].runStatus, 'running');
  assert.equal(running.sessions[1].runStatus, 'idle');
  release.resolve();
  await f.app.locals.agendas.waitForIdle(agenda.id);
  const saved = (await f.request('/api/agendas/' + agenda.id)).body;
  assert.equal(saved.runStatus, 'completed');
  assert.equal(saved.currentIndex, 2);
  assert.equal(integrations.calls.length, 14);
  assert.deepEqual(integrations.calls.map((call) => JSON.parse(call.user).topic.title), [
    ...Array(7).fill(topics[0].title), ...Array(7).fill(topics[1].title),
  ]);
  assert.ok(saved.sessions.every((session) => session.turns.length === 6 && session.synthesis && session.runStatus === 'completed'));
  assert.ok(saved.sessions[0].turns[0].note);
  const firstContext = JSON.parse(integrations.calls[0].user);
  const secondContext = JSON.parse(integrations.calls[7].user);
  assert.equal(firstContext.question, 'Zoek toetsbare verbanden.');
  assert.equal(firstContext.relatedTopics[0].id, topics[1].id);
  assert.equal(firstContext.priorInsights.length, 0);
  assert.equal(secondContext.priorInsights[0].topicId, topics[0].id);
  assert.match(secondContext.priorInsights[0].status, /Onbevestigde AI/);
  assert.deepEqual(secondContext.priorInsights[0].hypotheses, synthesis.hypotheses);
  assert.ok(saved.sessions[0].turns[0].citations.some((citation) => citation.id === topics[1].id && citation.url === topics[1].sourceUrl));
});

test('only one agenda runs and terminal agendas never silently restart', async (t) => {
  const f = await fixture(t, adapters({ generateJson: () => new Promise(() => {}) }));
  const first = await f.create([topics[0].id]);
  const second = await f.create([topics[1].id]);
  assert.equal((await f.request('/api/agendas/' + first.id + '/start', { method: 'POST', body: {} })).status, 202);
  assert.equal((await f.request('/api/agendas/' + first.id + '/start', { method: 'POST', body: {} })).status, 409);
  assert.equal((await f.request('/api/agendas/' + second.id + '/start', { method: 'POST', body: {} })).status, 409);
  assert.equal(f.store.getAgenda(second.id).runStatus, 'idle');
  await f.request('/api/agendas/' + first.id + '/cancel', { method: 'POST', body: {} });
  await f.app.locals.agendas.waitForIdle(first.id);
  assert.equal((await f.request('/api/agendas/' + first.id + '/start', { method: 'POST', body: {} })).status, 409);
});

test('cancel aborts current generation, skips remaining topics and ignores late results', async (t) => {
  const entered = Promise.withResolvers();
  const late = Promise.withResolvers();
  let modelSignal;
  let calls = 0;
  const f = await fixture(t, adapters({ generateJson: ({ signal }) => { calls += 1; modelSignal = signal; entered.resolve(); return late.promise; } }));
  const agenda = await f.create();
  f.app.locals.agendas.start(agenda.id);
  await entered.promise;
  const cancelled = await f.request('/api/agendas/' + agenda.id + '/cancel', { method: 'POST', body: {} });
  assert.equal(cancelled.body.runStatus, 'cancelled');
  assert.ok(cancelled.body.sessions.every((session) => session.runStatus === 'cancelled'));
  await f.app.locals.agendas.waitForIdle(agenda.id);
  assert.equal(modelSignal.aborted, true);
  late.resolve({ text: 'Late contribution', citationIds: [] });
  await new Promise(setImmediate);
  assert.equal(calls, 1);
  assert.ok(f.app.locals.agendas.getAgenda(agenda.id).sessions.every((session) => session.turns.length === 0));
  assert.equal((await f.request('/api/agendas/' + agenda.id + '/cancel', { method: 'POST', body: {} })).body.runStatus, 'cancelled');
});

test('cancel an idle agenda makes no provider calls and does not cancel another active agenda', async (t) => {
  const f = await fixture(t, adapters({ generateJson: () => new Promise(() => {}) }));
  const running = await f.create([topics[0].id]);
  const idle = await f.create([topics[1].id]);
  f.app.locals.agendas.start(running.id);
  const cancelled = f.app.locals.agendas.cancel(idle.id);
  assert.equal(cancelled.runStatus, 'cancelled');
  assert.equal(cancelled.sessions[0].runStatus, 'cancelled');
  assert.equal(f.app.locals.agendas.getAgenda(running.id).runStatus, 'running');
});

test('a failed topic retains completed predecessors and never starts later topics', async (t) => {
  const integrations = adapters();
  const generate = integrations.generateJson;
  integrations.generateJson = (input) => {
    if (JSON.parse(input.user).topic.title === topics[1].title) throw new Error('api-key=private-failure');
    return generate(input);
  };
  const f = await fixture(t, integrations);
  const agenda = await f.create(topics.slice(0, 3).map((topic) => topic.id));
  f.app.locals.agendas.start(agenda.id);
  await f.app.locals.agendas.waitForIdle(agenda.id);
  const saved = f.app.locals.agendas.getAgenda(agenda.id);
  assert.equal(saved.runStatus, 'failed');
  assert.equal(saved.currentIndex, 1);
  assert.deepEqual(saved.sessions.map((session) => session.runStatus), ['completed', 'failed', 'idle']);
  assert.equal(saved.sessions[0].turns.length, 6);
  assert.equal(saved.sessions[2].turns.length, 0);
  assert.equal(saved.error.includes('private-failure'), false);
  assert.throws(() => f.app.locals.agendas.start(agenda.id), { status: 409 });
});

test('agenda-owned pending and running sessions reject standalone control', async (t) => {
  const f = await fixture(t, adapters({ generateJson: () => new Promise(() => {}) }));
  const agenda = await f.create();
  for (const sessionId of agenda.sessionIds) {
    assert.equal((await f.request('/api/sessions/' + sessionId + '/debate', { method: 'POST', body: {} })).status, 409);
    assert.equal((await f.request('/api/sessions/' + sessionId + '/cancel', { method: 'POST' })).status, 409);
  }
  f.app.locals.agendas.start(agenda.id);
  assert.equal((await f.request('/api/sessions/' + agenda.sessionIds[0] + '/cancel', { method: 'POST' })).status, 409);
});

test('agenda validation rejects duplicates, bounds, foreign origins and malformed control bodies', async (t) => {
  const f = await fixture(t);
  for (const topicIds of [[], [topics[0].id, topics[0].id], topics.map((topic) => topic.id)]) {
    assert.equal((await f.request('/api/agendas', { method: 'POST', body: { topicIds } })).status, 400);
  }
  assert.equal((await f.request('/api/agendas', { method: 'POST', body: { topicIds: [topics[0].id], focus: 'x'.repeat(2001) } })).status, 400);
  assert.equal((await f.request('/api/agendas', { method: 'POST', body: { topicIds: [topics[0].id] }, headers: { origin: 'https://attacker.invalid' } })).status, 403);
  assert.equal((await f.request('/api/agendas/not-an-id')).status, 400);
  const agenda = await f.create();
  assert.equal((await f.request('/api/agendas/' + agenda.id + '/start', { method: 'POST', body: { topicIds: [] } })).status, 400);
  assert.equal(f.store.getAgenda(agenda.id).runStatus, 'idle');
});

test('missing topics and quotas leave existing sessions untouched without partial agendas', async (t) => {
  const f = await fixture(t, adapters(), { maxSessions: 2 });
  const existing = f.store.createSession(topics[0], 'Bestaand');
  const missing = await f.request('/api/agendas', { method: 'POST', body: { topicIds: [topics[1].id, 'missing'] } });
  assert.equal(missing.status, 404);
  assert.equal(f.store.listSessions().length, 1);
  assert.equal(f.store.listAgendas().length, 0);
  const full = await f.request('/api/agendas', { method: 'POST', body: { topicIds: [topics[1].id, topics[2].id] } });
  assert.equal(full.status, 409);
  assert.equal(f.store.listSessions().length, 1);
  assert.equal(f.store.getSession(existing.id).title, 'Bestaand');
  const cyclic = { ...topics[2] }; cyclic.self = cyclic;
  assert.throws(() => f.store.createAgenda([cyclic]));
  assert.equal(f.store.listSessions().length, 1);
  assert.equal(f.store.listAgendas().length, 0);
});

test('atomic agenda creation rolls back earlier session inserts if a later insert fails', () => {
  const store = createStore({ filename: ':memory:' });
  try {
    const existing = store.createSession(topics[6]);
    const cyclic = { ...topics[1] }; cyclic.self = cyclic;
    assert.throws(() => store.createAgenda([topics[0], cyclic]));
    assert.equal(store.listSessions().length, 1);
    assert.equal(store.listSessions()[0].id, existing.id);
    assert.equal(store.listAgendas().length, 0);
  } finally { store.close(); }
});

test('restart recovers a running agenda and topic while preserving completed and unrelated sessions', () => {
  const directory = mkdtempSync(join(tmpdir(), 'vto-agenda-'));
  const filename = join(directory, 'test.sqlite');
  let store;
  try {
    store = createStore({ filename });
    const existing = store.createSession(topics[6]);
    const agenda = store.createAgenda(topics.slice(0, 3));
    store.mutateSession(agenda.sessionIds[0], (session) => { session.runStatus = 'completed'; session.synthesis = synthesis; });
    store.mutateSession(agenda.sessionIds[1], (session) => { session.runStatus = 'running'; });
    store.mutateAgenda(agenda.id, (current) => { current.runStatus = 'running'; current.currentIndex = 1; });
    store.close();
    store = createStore({ filename });
    assert.equal(store.getAgenda(agenda.id).runStatus, 'failed');
    assert.match(store.getAgenda(agenda.id).error, /herstart/);
    assert.equal(store.getAgenda(agenda.id).currentIndex, 1);
    assert.equal(store.getSession(agenda.sessionIds[0]).runStatus, 'completed');
    assert.equal(store.getSession(agenda.sessionIds[1]).runStatus, 'failed');
    assert.equal(store.getSession(agenda.sessionIds[2]).runStatus, 'idle');
    assert.equal(store.getSession(existing.id).runStatus, 'idle');
  } finally { store?.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('agenda observes global debate capacity without changing its idle state', async (t) => {
  const f = await fixture(t, adapters({ generateJson: () => new Promise(() => {}) }), { debateOptions: { maxConcurrent: 1 } });
  const standalone = f.store.createSession(topics[6]);
  f.app.locals.debates.start(standalone.id);
  const agenda = await f.create();
  assert.throws(() => f.app.locals.agendas.start(agenda.id), { status: 429 });
  assert.equal(f.store.getAgenda(agenda.id).runStatus, 'idle');
});
