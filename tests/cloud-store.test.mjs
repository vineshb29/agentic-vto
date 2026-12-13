import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { createCloudStore } from '../server/cloud-store.mjs';

export const cloudConfig = { AZURE_COSMOS_DATABASE_NAME: 'TestDB', AZURE_COSMOS_VTO_CONTAINER: 'AgenticVTO', VTO_WORKSPACE_ID: 'test-workspace' };
export const cloudTopic = (id = 'topic-1') => ({ id, title: 'Testonderwerp ' + id, summary: 'Synthetische testbron.', category: 'Btw', date: '2026-03-02', sourceUrl: 'https://example.org/' + id, sourceLabel: 'Testbron', questions: [], followUps: [], tags: [] });
export function sessionRecord() {
  const date = '2026-03-02T00:00:00.000Z';
  return { id: randomUUID(), title: 'Bestaand overleg', topic: cloudTopic(), createdAt: date, updatedAt: date,
    status: 'draft', runStatus: 'idle', error: null, notes: '', turns: [], synthesis: null, actions: [], discussionQuestions: [] };
}

/** A shared SDK-shaped test double; importing this file does not register its tests. */
export function mockCosmos() {
  let version = 0;
  const docs = new Map();
  const control = { beforeBatch: null, conflicts: 0, failAt: -1, batches: [], queries: [], targets: [] };
  const clone = (value) => structuredClone(value);
  const client = { database(database) { return { container(name) {
    control.targets.push({ database, name });
    return {
      item(id, partition) { return { async read(options = {}) {
        options.abortSignal?.throwIfAborted();
        const resource = docs.get(partition + '/' + id);
        if (!resource) throw Object.assign(new Error('mock secret missing'), { code: 404 });
        return { resource: clone(resource) };
      } }; },
      items: {
        query(query, options) { return { async fetchAll() {
          options.abortSignal?.throwIfAborted();
          control.queries.push({ query: clone(query), options: { partitionKey: options.partitionKey } });
          const workspace = query.parameters.find((item) => item.name === '@workspace').value;
          const kind = query.parameters.find((item) => item.name === '@kind').value;
          assert.equal(options.partitionKey, workspace);
          return { resources: [...docs.values()].filter((doc) => doc.workspaceId === workspace && doc.kind === kind).slice(0, 100).map(clone) };
        } }; },
        async batch(operations, partition, options = {}) {
          options.abortSignal?.throwIfAborted(); control.batches.push(clone(operations));
          if (control.beforeBatch) { const callback = control.beforeBatch; control.beforeBatch = null; await callback(operations); }
          if (control.conflicts > 0) { control.conflicts -= 1; return { code: 412, result: [{ statusCode: 412 }] }; }
          const next = new Map(docs);
          for (let index = 0; index < operations.length; index += 1) {
            const operation = operations[index];
            if (control.failAt === index) return { code: 500, result: [{ statusCode: 500 }] };
            const id = operation.id || operation.resourceBody.id, key = partition + '/' + id, old = next.get(key);
            if (operation.operationType === 'Create' && old) return { code: 409, result: [{ statusCode: 409 }] };
            if (operation.operationType !== 'Create' && !old) return { code: 404, result: [{ statusCode: 404 }] };
            if (operation.ifMatch && old?._etag !== operation.ifMatch) return { code: 412, result: [{ statusCode: 412 }] };
            if (operation.operationType === 'Delete') next.delete(key);
            else {
              assert.equal(operation.resourceBody.workspaceId, partition);
              assert.equal(operation.resourceBody.schemaVersion, 1);
              next.set(key, { ...clone(operation.resourceBody), _etag: String(++version) });
            }
          }
          docs.clear(); for (const [key, doc] of next) docs.set(key, doc);
          return { code: 200, result: operations.map(() => ({ statusCode: 200 })) };
        },
      },
    };
  } }; } };
  return { client, docs, control, store: (options = {}) => createCloudStore({ config: cloudConfig, client, ...options }) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  test('application container isolation is enforced before any SDK operation', () => {
    const mock = mockCosmos();
    for (const name of ['taxapp', 'ARTICLES', 'CharlesWeeklySignals']) {
      assert.throws(() => mock.store({ config: { ...cloudConfig, AZURE_COSMOS_VTO_CONTAINER: name } }), { status: 503 });
    }
    assert.equal(mock.control.targets.length, 0);
  });

  test('workspace-scoped reads and writes never expose another partition', async () => {
    const mock = mockCosmos(), first = mock.store(), second = mock.store({ config: { ...cloudConfig, VTO_WORKSPACE_ID: 'other-workspace' } });
    const session = await first.createSession(cloudTopic());
    assert.equal(await second.getSession(session.id), null);
    assert.deepEqual(await second.listSessions(), []);
    assert.equal((await first.listSessions())[0].id, session.id);
    assert.ok(mock.control.targets.every((target) => target.name === 'AgenticVTO'));
    const doc = mock.docs.get(cloudConfig.VTO_WORKSPACE_ID + '/session:' + session.id);
    assert.equal(doc.kind, 'session'); assert.equal(doc.data.id, session.id);
  });

  test('agenda creation is atomic and failure leaves no partial sessions or quota', async () => {
    const mock = mockCosmos(), store = mock.store(); mock.control.failAt = 2;
    await assert.rejects(store.createAgenda([cloudTopic('one'), cloudTopic('two')]), { status: 503 });
    assert.equal(mock.docs.size, 0);
    mock.control.failAt = -1;
    const agenda = await store.createAgenda([cloudTopic('one'), cloudTopic('two')], 'Week', 'Mkb');
    assert.equal(agenda.sessionIds.length, 2);
    assert.equal((await store.listSessions()).length, 2);
    assert.equal(mock.docs.get(cloudConfig.VTO_WORKSPACE_ID + '/quota:workspace').data.sessions, 2);
  });

  test('ETag conflicts retry a callback against fresh state', async () => {
    const mock = mockCosmos(), store = mock.store(); const session = await store.createSession(cloudTopic());
    mock.control.conflicts = 1;
    let calls = 0;
    await store.mutateSession(session.id, (current) => { calls += 1; current.notes += 'bewaard'; });
    assert.equal(calls, 2); assert.equal((await store.getSession(session.id)).notes, 'bewaard');
  });

  test('quota reservation prevents concurrent creation exceeding 100 sessions', async () => {
    const mock = mockCosmos(), store = mock.store();
    await store.importEntities({ sessions: Array.from({ length: 99 }, sessionRecord) });
    const results = await Promise.allSettled([store.createSession(cloudTopic('a')), store.createSession(cloudTopic('b'))]);
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    assert.equal((await store.listSessions()).length, 100);
    assert.equal(mock.docs.get(cloudConfig.VTO_WORKSPACE_ID + '/quota:workspace').data.sessions, 100);
  });

  test('running or linked sessions cannot be deleted separately; agenda delete is atomic', async () => {
    const mock = mockCosmos(), store = mock.store(); const agenda = await store.createAgenda([cloudTopic('a'), cloudTopic('b')]);
    await assert.rejects(store.deleteSession(agenda.sessionIds[0]), { status: 409 });
    await store.start('agenda', agenda.id);
    await assert.rejects(store.deleteAgenda(agenda.id), { status: 409 });
    await store.cancel('agenda', agenda.id);
    mock.control.failAt = 2;
    await assert.rejects(store.deleteAgenda(agenda.id), { status: 503 });
    assert.ok(await store.getSession(agenda.sessionIds[0]));
    mock.control.failAt = -1; await store.deleteAgenda(agenda.id);
    assert.equal(await store.getAgenda(agenda.id), null);
    assert.equal(await store.getSession(agenda.sessionIds[0]), null);
    assert.equal(mock.docs.get(cloudConfig.VTO_WORKSPACE_ID + '/quota:workspace').data.sessions, 0);
  });

  test('deletion refuses a shared imported child rather than deleting another agenda’s record', async () => {
    const mock = mockCosmos(), store = mock.store();
    const first = await store.createAgenda([cloudTopic('one')]);
    const second = await store.createAgenda([cloudTopic('two')]);
    await store.mutateAgenda(second.id, (agenda) => { agenda.sessionIds.push(first.sessionIds[0]); });
    await assert.rejects(store.deleteAgenda(first.id), { status: 409 });
    assert.ok(await store.getSession(first.sessionIds[0]));
    assert.ok(await store.getAgenda(first.id));
  });

  test('lease expiry fences stale output and a reclaimed step commits once', async () => {
    let time = 1000;
    const mock = mockCosmos(), store = mock.store({ now: () => time });
    const agenda = await store.createAgenda([cloudTopic()]); await store.start('agenda', agenda.id);
    const old = await store.acquireStep('agenda', agenda.id, { leaseMs: 100 });
    assert.equal(await store.acquireStep('agenda', agenda.id, { leaseMs: 100 }), null);
    time += 101;
    const fresh = await store.acquireStep('agenda', agenda.id, { leaseMs: 100 });
    assert.ok(fresh.fence > old.fence);
    const result = { turn: { id: randomUUID(), text: 'Saved', citations: [], agent: 'chair' } };
    assert.equal(await store.commitStep(old, result), false);
    assert.equal(await store.commitStep(fresh, result), true);
    assert.equal(await store.commitStep(fresh, result), false);
    assert.equal((await store.getSession(agenda.sessionIds[0])).turns.length, 1);
  });

  test('cancellation and subsequent deletion prevent in-flight resurrection', async () => {
    const mock = mockCosmos(), store = mock.store(); const agenda = await store.createAgenda([cloudTopic()]);
    await store.start('agenda', agenda.id); const lease = await store.acquireStep('agenda', agenda.id);
    await store.cancel('agenda', agenda.id); await store.deleteAgenda(agenda.id);
    assert.equal(await store.commitStep(lease, { turn: { id: randomUUID(), text: 'Late', citations: [] } }), false);
    assert.equal(await store.getSession(lease.sessionId), null);
  });

  test('a cancelled owner racing a commit defeats the conditional transaction', async () => {
    const mock = mockCosmos(), store = mock.store(); const agenda = await store.createAgenda([cloudTopic()]);
    await store.start('agenda', agenda.id); const lease = await store.acquireStep('agenda', agenda.id);
    mock.control.beforeBatch = () => store.cancel('agenda', agenda.id);
    assert.equal(await store.commitStep(lease, { turn: { id: randomUUID(), text: 'Late', citations: [] } }), false);
    assert.equal((await store.getSession(lease.sessionId)).turns.length, 0);
  });

  test('concurrent notes are preserved when a generated turn commits', async () => {
    const mock = mockCosmos(), store = mock.store(); const session = await store.createSession(cloudTopic());
    await store.start('session', session.id, 'Vraag'); const lease = await store.acquireStep('session', session.id);
    await store.mutateSession(session.id, (current) => { current.notes = 'Eigen notitie'; });
    await store.commitStep(lease, { turn: { id: randomUUID(), text: 'Bijdrage', citations: [] } });
    assert.equal((await store.getSession(session.id)).notes, 'Eigen notitie');
  });

  test('migration preserves UUIDs, is repeatable, and never overwrites differing records', async () => {
    const mock = mockCosmos(), store = mock.store(), session = sessionRecord();
    assert.deepEqual(await store.importEntities({ sessions: [session] }), { imported: 1, skipped: 0 });
    assert.deepEqual(await store.importEntities({ sessions: [session] }), { imported: 0, skipped: 1 });
    await assert.rejects(store.importEntities({ sessions: [{ ...session, notes: 'Different' }] }), { status: 409 });
    assert.equal((await store.getSession(session.id)).notes, '');
  });

  test('durable start rate limits cannot be bypassed by repeated cancellation', async () => {
    let time = 0; const mock = mockCosmos(), store = mock.store({ now: () => time });
    const session = await store.createSession(cloudTopic());
    for (let index = 0; index < 10; index += 1) { await store.start('session', session.id); await store.cancel('session', session.id); }
    await assert.rejects(store.start('session', session.id), { status: 429 });
    time = 60000; await store.start('session', session.id);
    assert.equal((await store.getSession(session.id)).runStatus, 'running');
  });

  test('login counters use durable hashed TTL buckets and fail after ten attempts', async () => {
    let time = 0; const mock = mockCosmos(), store = mock.store({ now: () => time });
    for (let index = 0; index < 10; index += 1) assert.equal((await store.consumeLoginAttempt('hashed-ip')).allowed, true);
    assert.equal((await store.consumeLoginAttempt('hashed-ip')).allowed, false);
    assert.ok([...mock.docs.values()].every((doc) => doc.kind === 'login' && doc.ttl === 900 && !doc.id.includes('hashed-ip')));
    time = 900000; assert.equal((await store.consumeLoginAttempt('hashed-ip')).allowed, true);
  });
}
