import test from 'node:test';
import assert from 'node:assert/strict';
import { mockCosmos, cloudTopic } from './cloud-store.test.mjs';
import { createCloudRunner } from '../server/cloud-runner.mjs';

export function fakeCloudIntegrations(overrides = {}) {
  const calls = [], evidenceCalls = [];
  return {
    calls, evidenceCalls,
    getHealth: async () => ({ status: 'ok', data: { configured: true, connected: true }, ai: { configured: true, deployment: 'fake' }, voice: { provider: 'browser', configured: false } }),
    getTopic: async (id) => id.startsWith('topic-') ? cloudTopic(id) : null,
    listTopics: async () => ({ topics: [cloudTopic()], categories: ['Btw'], nextCursor: null }),
    getEvidence: async (topic) => { evidenceCalls.push(topic.id); return [{ id: topic.id, title: topic.title, url: topic.sourceUrl, excerpt: topic.summary }]; },
    generateJson: async (input) => {
      calls.push(input);
      if (input.system.includes('Maak als voorzitter een evenwichtige synthese')) return {
        summary: 'Controleer de cliëntfeiten.', agreements: ['Bronnen controleren'], disagreements: [], openQuestions: ['Welke feiten ontbreken?'],
        hypotheses: ['Onbevestigd: toets de toepassing bij verschillende segmenten.'], actions: [{ text: 'Controleer de bron.', owner: '', dueDate: '' }],
      };
      const context = JSON.parse(input.user);
      return { text: 'Deze inhoudelijke bijdrage is een toetsbare hypothese.', citationIds: [...context.sources.map((source) => source.id), 'invented'],
        note: { kind: 'hypothesis', text: 'Onbevestigd: toets dit met cliëntfeiten.' },
        diagram: { title: 'Toets', nodes: [{ id: 'a', label: 'Cliëntfeiten' }], edges: [] },
        visualCues: [{ quote: 'inhoudelijke bijdrage is een toetsbare hypothese', title: 'Te toetsen', kind: 'hypothesis', nodeIds: ['a'], edgeIndexes: [] }] };
    },
    ...overrides,
  };
}

const ownFile = new URL(import.meta.url).pathname.endsWith('/' + (process.argv[1] || '').replaceAll('\\', '/').split('/').at(-1));
if (ownFile) {
  test('start and GET never generate; each advance persists exactly one of seven steps', async () => {
    const mock = mockCosmos(), store = mock.store(), integrations = fakeCloudIntegrations();
    const agenda = await store.createAgenda([cloudTopic()]);
    let runner = createCloudRunner({ store, integrations });
    await runner.startAgenda(agenda.id); await runner.getAgenda(agenda.id);
    assert.equal(integrations.calls.length, 0);
    let result = await runner.advanceAgenda(agenda.id);
    assert.equal(result.entity.sessions[0].turns.length, 1);
    assert.equal(result.entity.sessions[0].turns[0].visualCues[0].start, 5);
    assert.equal(result.entity.sessions[0].turns[0].citations.some((source) => source.id === 'invented'), false);
    await runner.close();
    runner = createCloudRunner({ store: mock.store(), integrations });
    for (let step = 1; step < 7; step += 1) {
      result = await runner.advanceAgenda(agenda.id);
      assert.equal(integrations.calls.length, step + 1);
    }
    assert.equal(result.entity.runStatus, 'completed');
    assert.equal(result.entity.sessions[0].turns.length, 6);
    assert.equal(result.entity.sessions[0].synthesis.hypotheses.length, 1);
    assert.equal(result.entity.sessions[0].actions[0].status, 'open');
    assert.equal(integrations.evidenceCalls.length, 1);
    await assert.rejects(runner.advanceAgenda(agenda.id), { status: 409 });
    await runner.close();
  });

  test('separate instances return busy instead of making parallel duplicate calls', async () => {
    const mock = mockCosmos(), store = mock.store(), entered = Promise.withResolvers(), finish = Promise.withResolvers();
    const integrations = fakeCloudIntegrations(); const generate = integrations.generateJson;
    integrations.generateJson = async (input) => { entered.resolve(); await finish.promise; return generate(input); };
    const first = createCloudRunner({ store, integrations }), second = createCloudRunner({ store: mock.store(), integrations });
    const agenda = await store.createAgenda([cloudTopic()]); await first.startAgenda(agenda.id);
    const request = first.advanceAgenda(agenda.id); await entered.promise;
    const busy = await second.advanceAgenda(agenda.id);
    assert.equal(busy.busy, true); assert.equal(busy.entity.sessions[0].turns.length, 0);
    finish.resolve(); const completed = await request;
    assert.equal(completed.entity.sessions[0].turns.length, 1); assert.equal(integrations.calls.length, 1);
    await first.close(); await second.close();
  });

  test('expired instance lease resumes the same cursor without duplicating earlier output', async () => {
    let time = 0; const mock = mockCosmos(), store = mock.store({ now: () => time }), integrations = fakeCloudIntegrations();
    const agenda = await store.createAgenda([cloudTopic()]); await store.start('agenda', agenda.id);
    await store.acquireStep('agenda', agenda.id, { leaseMs: 10 }); time = 11;
    const runner = createCloudRunner({ store, integrations });
    const result = await runner.advanceAgenda(agenda.id);
    assert.equal(result.entity.sessions[0].turns[0].agent, 'chair'); assert.equal(integrations.calls.length, 1);
    await runner.close();
  });

  test('cancel and delete while a model call is in flight never resurrect records', async () => {
    const mock = mockCosmos(), store = mock.store(), entered = Promise.withResolvers(), finish = Promise.withResolvers();
    const integrations = fakeCloudIntegrations(); const generate = integrations.generateJson;
    integrations.generateJson = async (input) => { entered.resolve(); await finish.promise; return generate(input); };
    const runner = createCloudRunner({ store, integrations }), agenda = await store.createAgenda([cloudTopic()]);
    await runner.startAgenda(agenda.id); const request = runner.advanceAgenda(agenda.id); await entered.promise;
    await runner.cancelAgenda(agenda.id); await store.deleteAgenda(agenda.id); finish.resolve();
    await assert.rejects(request, { status: 404 });
    assert.equal(await store.getSession(agenda.sessionIds[0]), null); await runner.close();
  });

  test('provider failure preserves earlier output and exposes no raw cloud exception', async () => {
    const mock = mockCosmos(), store = mock.store(), integrations = fakeCloudIntegrations();
    const generate = integrations.generateJson; let count = 0;
    integrations.generateJson = (input) => { if (++count === 2) throw new Error('api-key=private-value'); return generate(input); };
    const runner = createCloudRunner({ store, integrations }), agenda = await store.createAgenda([cloudTopic(), cloudTopic('topic-2')]);
    await runner.startAgenda(agenda.id); await runner.advanceAgenda(agenda.id);
    const failed = await runner.advanceAgenda(agenda.id);
    assert.equal(failed.entity.runStatus, 'failed'); assert.equal(failed.entity.sessions[0].turns.length, 1);
    assert.equal(failed.entity.sessions[1].runStatus, 'idle'); assert.equal(failed.entity.error.includes('private-value'), false);
    await runner.close();
  });

  test('caller abort and hard request deadline remain bounded with noncooperative adapters', async () => {
    const mock = mockCosmos(), store = mock.store();
    const runner = createCloudRunner({ store, integrations: fakeCloudIntegrations(), stepGenerator: () => new Promise(() => {}), requestTimeoutMs: 20 });
    const agenda = await store.createAgenda([cloudTopic()]); await runner.startAgenda(agenda.id);
    await assert.rejects(runner.advanceAgenda(agenda.id), { status: 504 });
    assert.equal((await runner.getAgenda(agenda.id)).runStatus, 'running');
    await runner.close();
  });

  test('subsequent topics receive related evidence and labelled unverified prior insights', async () => {
    const mock = mockCosmos(), store = mock.store(), integrations = fakeCloudIntegrations();
    const runner = createCloudRunner({ store, integrations }), agenda = await store.createAgenda([cloudTopic(), cloudTopic('topic-2')], 'Twee', 'Focus');
    await runner.startAgenda(agenda.id);
    for (let index = 0; index < 8; index += 1) await runner.advanceAgenda(agenda.id);
    const context = JSON.parse(integrations.calls[7].user);
    assert.equal(context.question, 'Focus'); assert.equal(context.priorInsights[0].topicId, 'topic-1');
    assert.match(context.priorInsights[0].status, /Onbevestigde AI/);
    assert.ok(context.sources.some((source) => source.id === 'topic-1'));
    await runner.close();
  });

  test('standalone sessions use the same durable six-turn plus synthesis progression', async () => {
    const mock = mockCosmos(), store = mock.store(), integrations = fakeCloudIntegrations();
    const runner = createCloudRunner({ store, integrations }), session = await store.createSession(cloudTopic());
    await runner.startSession(session.id, 'Een vraag');
    for (let index = 0; index < 7; index += 1) await runner.advanceSession(session.id);
    assert.equal((await runner.getSession(session.id)).runStatus, 'completed');
    await store.deleteSession(session.id); assert.equal(await store.getSession(session.id), null);
    await runner.close();
  });
}
