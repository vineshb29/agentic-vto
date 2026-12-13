import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { createVoiceService, validateTimings, validateCaptionMode } from '../server/voice-service.mjs';
import { createApp } from '../server/index.mjs';
import { createStore } from '../server/store.mjs';

const audio = () => Buffer.from('ID3-test-audio');
function serviceFixture(t, options) {
  const service = createVoiceService(options); t.after(() => service.close()); return service;
}

test('duplicate consumers share one synthesis and one abort cannot cancel another', async (t) => {
  const entered = Promise.withResolvers(), finish = Promise.withResolvers();
  let signal, calls = 0;
  const service = serviceFixture(t, { synthesize: (input) => { signal = input.signal; calls += 1; entered.resolve(); return finish.promise; } });
  const controller = new AbortController();
  const first = service.prepare({ text: 'Dezelfde tekst', priority: 'prefetch', signal: controller.signal });
  const second = service.prepare({ text: 'Dezelfde tekst', priority: 'playback' });
  await entered.promise;
  controller.abort(); await assert.rejects(first, { name: 'AbortError' });
  assert.equal(signal.aborted, false);
  finish.resolve(audio());
  assert.equal((await second).cache, 'shared');
  assert.equal(calls, 1);
  assert.equal((await service.prepare({ text: 'Dezelfde tekst' })).cache, 'hit');
  assert.equal(calls, 1);
});

test('last abort cancels underlying work and late results cannot overwrite fresh work', async (t) => {
  const entered = Promise.withResolvers(), finish = Promise.withResolvers();
  let calls = 0, signal;
  const service = serviceFixture(t, { synthesize: (input) => {
    calls += 1;
    if (calls === 1) { signal = input.signal; entered.resolve(); return finish.promise; }
    return audio();
  } });
  const controller = new AbortController();
  const old = service.prepare({ text: 'Opnieuw', signal: controller.signal });
  await entered.promise;
  controller.abort(); await assert.rejects(old, { name: 'AbortError' });
  assert.equal(signal.aborted, true);
  assert.equal((await service.prepare({ text: 'Opnieuw' })).cache, 'miss');
  finish.resolve(Buffer.from('ID3-stale-audio'));
  await new Promise(setImmediate);
  assert.equal((await service.prepare({ text: 'Opnieuw' })).audio.toString(), 'ID3-test-audio');
  assert.equal(calls, 2);
});

test('playback jumps ahead of queued prefetch and queued duplicates are promoted', async (t) => {
  const start = Promise.withResolvers(), finish = Promise.withResolvers();
  const order = [];
  const service = serviceFixture(t, { synthesize: async ({ text }) => {
    order.push(text);
    if (text === 'first') { start.resolve(); await finish.promise; }
    return audio();
  } });
  const first = service.prepare({ text: 'first' }); await start.promise;
  const prefetched = service.prepare({ text: 'prefetch', priority: 'prefetch' });
  const promoted = service.prepare({ text: 'promoted', priority: 'prefetch' });
  const consumer = service.prepare({ text: 'promoted', priority: 'playback' });
  finish.resolve(); await Promise.all([first, prefetched, promoted, consumer]);
  assert.deepEqual(order, ['first', 'promoted', 'prefetch']);
});

test('pending queue and waiter caps provide bounded backpressure', async (t) => {
  const finish = Promise.withResolvers();
  const service = serviceFixture(t, { maxPending: 1, maxWaiters: 2, synthesize: () => finish.promise });
  const first = service.prepare({ text: 'first' });
  const shared = service.prepare({ text: 'first' });
  await assert.rejects(service.prepare({ text: 'first' }), { status: 429 });
  const second = service.prepare({ text: 'second' });
  await assert.rejects(service.prepare({ text: 'third' }), { status: 429 });
  assert.equal(service.stats.pending, 1);
  finish.resolve(audio()); await Promise.all([first, shared, second]);
});

test('byte LRU evicts oldest entries and fingerprints and speakers separate cache keys', async (t) => {
  let identity = 'model-a', calls = 0;
  const service = serviceFixture(t, { maxBytes: audio().length * 2, fingerprint: () => identity,
    synthesize: () => { calls += 1; return audio(); } });
  await service.prepare({ text: 'one' }); await service.prepare({ text: 'two' });
  assert.equal((await service.prepare({ text: 'one' })).cache, 'hit');
  await service.prepare({ text: 'three' });
  assert.equal(service.stats.cacheEntries, 2);
  assert.ok(service.stats.cacheBytes <= audio().length * 2);
  assert.equal((await service.prepare({ text: 'two' })).cache, 'miss');
  identity = 'model-b';
  assert.equal((await service.prepare({ text: 'two' })).cache, 'miss');
  assert.equal((await service.prepare({ text: 'two', agent: 'analyst' })).cache, 'miss');
  assert.equal(calls, 6);
});

test('oversized cache entries bypass cache and nonaudio never caches', async (t) => {
  let calls = 0;
  const service = serviceFixture(t, { maxBytes: 1, synthesize: () => { calls += 1; return audio(); } });
  await service.prepare({ text: 'one' }); await service.prepare({ text: 'one' });
  assert.equal(calls, 2); assert.equal(service.stats.cacheBytes, 0);
  const invalid = serviceFixture(t, { synthesize: () => Buffer.from('secret not-audio') });
  await assert.rejects(invalid.prepare({ text: 'one' }), (error) => error.status === 503 && !error.message.includes('secret'));
  assert.equal(invalid.stats.cacheEntries, 0);
});

test('generation deadline and close release callers even if adapter ignores abort', async (t) => {
  const timeout = serviceFixture(t, { timeoutMs: 15, synthesize: () => new Promise(() => {}) });
  await assert.rejects(timeout.prepare({ text: 'one' }), { status: 503 });
  const service = serviceFixture(t, { synthesize: () => new Promise(() => {}) });
  const active = service.prepare({ text: 'active' });
  const queued = service.prepare({ text: 'queued' });
  const done = Promise.allSettled([active, queued]);
  await service.close();
  assert.ok((await done).every((result) => result.status === 'rejected' && result.reason.name === 'AbortError'));
  assert.deepEqual(service.stats, { active: 0, pending: 0, cacheEntries: 0, cacheBytes: 0, inflight: 0 });
});

test('timings are numeric, ordered, bounded, and never serialize arbitrary metadata', () => {
  assert.deepEqual(validateTimings([[0, 1, 0, 4], [1, 2.5, 5, 9]], 10), [[0, 1, 0, 4], [1, 2.5, 5, 9]]);
  for (const value of [null, [], [[0, Infinity, 0, 2]], [[0, 1, 0, 101]], [[0, 1, 0, 4], [0.5, 2, 5, 8]],
    [[0, 1, 0, 4], [1, 2, 3, 8]], [[0, 1, 0.5, 4]], [[0, 1, 0, 4, 'secret']], [[0, 1, 0, '4']],
    Array.from({ length: 129 }, (_, index) => [index, index + 1, index, index + 1])]) {
    assert.equal(validateTimings(value, 100), undefined);
  }
});

async function apiFixture(t, synthesizeSpeech) {
  const store = createStore({ filename: ':memory:' });
  const app = createApp({ store, integrations: { synthesizeSpeech } });
  const server = createServer(app); await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const base = 'http://127.0.0.1:' + server.address().port;
  const session = store.createSession({ id: 'test', title: 'Test', summary: 'Test', category: '', questions: [], followUps: [] });
  const turnId = randomUUID();
  store.mutateSession(session.id, (current) => current.turns.push({ id: turnId, agent: 'chair', text: 'Een korte zin.', citations: [] }));
  t.after(async () => { await app.locals.close(); await new Promise((done) => { server.close(done); server.closeAllConnections(); }); store.close(); });
  const body = { sessionId: session.id, turnId };
  const request = (extra = {}, signal) => fetch(base + '/api/voice', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, ...extra }), signal });
  return { request, app, store, base };
}

test('voice API deduplicates prefetch and playback, returns numeric timings and cache headers', async (t) => {
  const entered = Promise.withResolvers(), finish = Promise.withResolvers(); let calls = 0;
  const f = await apiFixture(t, () => { calls += 1; entered.resolve(); return finish.promise; });
  const first = f.request({ priority: 'prefetch' }); await entered.promise;
  const second = f.request({ priority: 'playback' });
  const bytes = audio(); bytes.vtoTimings = [[0, 1.25, 0, 14]]; bytes.vtoCaptionMode = 'segments';
  finish.resolve(bytes);
  const responses = await Promise.all([first, second]);
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.headers.get('x-vto-timing')), bytes.vtoTimings);
    assert.equal(response.headers.get('x-vto-captions'), 'segments');
    assert.match(response.headers.get('server-timing'), /^speech;dur=\d+$/);
    assert.equal(await response.text(), 'ID3-test-audio');
  }
  assert.equal(calls, 1);
  const cached = await f.request();
  assert.equal(cached.headers.get('x-vto-cache'), 'hit');
  assert.equal(cached.headers.get('x-vto-captions'), 'segments'); await cached.arrayBuffer();
  assert.equal((await f.request({ priority: 'invalid' })).status, 400);
  assert.equal((await f.request({ text: 'arbitrary' })).status, 400);
});

test('exact captions require bounded complete UTF16-safe source coverage', () => {
  const text = 'Hallo 😀 dag.';
  const rows = [[0, 0.7, 0, 8], [0.7, 2.2, 9, 13]];
  assert.equal(validateCaptionMode('segments', rows, text), 'segments');
  assert.equal(validateCaptionMode(undefined, rows, text), undefined);
  assert.equal(validateCaptionMode('words', rows, text), undefined);
  assert.equal(validateCaptionMode('segments', [[0, 1, 0, 7], [1, 2, 7, 13]], text), undefined);
  assert.equal(validateCaptionMode('segments', [[0, 1, 0, 5], [1, 2, 9, 13]], text), undefined);
  assert.equal(validateCaptionMode('segments', [[0, 1, 0, 8]], text), undefined);
  assert.equal(validateCaptionMode('segments', [[0, 1, 0, 97]], 'x'.repeat(97)), undefined);
  const many = Array.from({ length: 128 }, (_, index) => [index, index + 1, index * 2, index * 2 + 1]);
  assert.equal(validateTimings(many, 256).length, 128);
  assert.equal(validateCaptionMode('segments', many, 'a '.repeat(128)), 'segments');
  assert.equal(validateTimings([...many, [128, 129, 256, 257]], 258), undefined);
});

test('legacy unmarked audio remains playable without claiming exact captions', async t => {
  const f = await apiFixture(t, () => { const bytes = audio(); bytes.vtoTimings = [[0, 1, 0, 14]]; return bytes; });
  const response = await f.request();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-vto-captions'), null);
  assert.ok(response.headers.get('x-vto-timing'));
  await response.arrayBuffer();
});

test('voice API omits invalid timing metadata instead of forwarding private strings', async (t) => {
  const f = await apiFixture(t, () => { const result = audio(); result.vtoTimings = [['secret', 1, 0, 4]]; return result; });
  const response = await f.request();
  assert.equal(response.status, 200); assert.equal(response.headers.get('x-vto-timing'), null);
  await response.arrayBuffer();
});

test('cancelling all queued consumers releases the slot without invoking synthesis', async (t) => {
  const entered = Promise.withResolvers(), finish = Promise.withResolvers();
  const calls = [];
  const service = serviceFixture(t, { maxPending: 1, synthesize: async ({ text }) => {
    calls.push(text);
    if (text === 'active') { entered.resolve(); await finish.promise; }
    return audio();
  } });
  const active = service.prepare({ text: 'active' }); await entered.promise;
  const controller = new AbortController();
  const cancelled = service.prepare({ text: 'cancelled', signal: controller.signal });
  controller.abort(); await assert.rejects(cancelled, { name: 'AbortError' });
  assert.equal(service.stats.pending, 0);
  const replacement = service.prepare({ text: 'replacement' });
  finish.resolve(); await Promise.all([active, replacement]);
  assert.deepEqual(calls, ['active', 'replacement']);
  assert.equal(service.stats.inflight, 0);
});

test('history summary endpoints omit embedded transcripts while full routes remain compatible', async (t) => {
  const f = await apiFixture(t, () => audio());
  const topic = { id: 'agenda-topic', title: 'Agenda', summary: 'Context blijft lokaal in de detailweergave.', category: '', questions: [], followUps: [] };
  const agenda = f.store.createAgenda([topic]);
  const sessions = await (await fetch(f.base + '/api/sessions?summary=1')).json();
  assert.ok(sessions.sessions.length > 0);
  for (const session of sessions.sessions) {
    assert.deepEqual(Object.keys(session).sort(), ['createdAt', 'id', 'runStatus', 'status', 'title', 'updatedAt']);
  }
  const summaries = await (await fetch(f.base + '/api/agendas?summary=1')).json();
  assert.equal(summaries.agendas[0].id, agenda.id);
  assert.equal(summaries.agendas[0].sessions, undefined);
  assert.deepEqual(Object.keys(summaries.agendas[0]).sort(), ['createdAt', 'currentIndex', 'error', 'focus', 'id', 'runStatus', 'sessionIds', 'title', 'updatedAt']);
  const fullSessions = await (await fetch(f.base + '/api/sessions')).json();
  assert.ok(fullSessions.sessions.some((session) => session.turns.length === 1));
  const fullAgendas = await (await fetch(f.base + '/api/agendas')).json();
  assert.equal(fullAgendas.agendas[0].sessions[0].topic.summary, topic.summary);
});
