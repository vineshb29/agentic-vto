import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createIntegrations, mapQueueTopic, categoryName, safeUrl, loadProviderConfig } from '../server/integrations.mjs';

const doc = { id: 'item-1', doc_type: 'queue_item', title: 'Fiscale ontwikkeling', domain: 'Vpb', one_line_summary: 'Korte bronbeschrijving', publication_date: null, date_captured: '2026-01-02', source_name: 'Officiële bron', url_or_path: 'https://example.test/source', jurisdiction: 'NL', status: 'needs_review' };
const ai = { AZURE_OPENAI_ENDPOINT: 'https://provided.openai.azure.com', AZURE_OPENAI_API_KEY: 'test-key', AZURE_OPENAI_API_VERSION: '2024-12-01-preview', BASE_MODEL: 'provided-model' };
function mockCosmos({ docs = [doc], next = null, failure = false } = {}) {
  const calls = [];
  const client = { database: () => ({ container: name => ({
    read: async () => { if (failure) throw Error('private connection detail'); return {}; },
    item: (id, partition) => ({ read: async () => { calls.push({ id, partition }); const resource = docs.find(d => d.id === id); if (!resource) throw Object.assign(Error('missing'), { code: 404 }); return { resource }; } }),
    items: { query: (spec, options) => {
      calls.push({ name, spec, options });
      return {
        fetchNext: async () => { if (failure) throw Error('secret-account-key'); return { resources: name === 'taxapp' ? docs : [], continuationToken: next }; },
        fetchAll: async () => ({ resources: ['Vpb', 'VAT', 'IB-Lh', ''] }),
      };
    } },
  }) }) };
  return { client, calls };
}

test('normalizes queue schema and rejects unsafe source links', () => {
  const topic = mapQueueTopic(doc);
  assert.equal(topic.category, 'Vennootschapsbelasting');
  assert.equal(topic.date, '2026-01-02T00:00:00.000Z');
  assert.equal(topic.id, 'queue:aXRlbS0x');
  assert.equal(topic.sourceUrl, doc.url_or_path);
  assert.equal(topic.summary, doc.one_line_summary);
  assert.equal(topic.questions.length, 3);
  assert.deepEqual(topic.followUps, []);
  assert.equal(mapQueueTopic({ ...doc, url_or_path: 'javascript:alert(1)' }).sourceUrl, null);
  assert.equal(mapQueueTopic({ ...doc, url_or_path: 'file:///private' }).sourceUrl, null);
  assert.equal(mapQueueTopic({}), null);
  assert.equal(safeUrl('https://user:password@example.test/'), null);
  assert.equal(categoryName('VAT'), 'Btw');
  assert.equal(categoryName('New domain'), 'New domain');
});

test('preserves actual follow-up and marks derived technical context', () => {
  const topic = mapQueueTopic({ ...doc, recommended_action: 'Bespreek de voorwaarden.', technical_analysis: 'Nog te verifiëren', questions: ['Is dit van toepassing?'] });
  assert.deepEqual(topic.followUps, ['Bespreek de voorwaarden.']);
  assert.deepEqual(topic.questions, ['Is dit van toepassing?']);
  assert.match(topic.context, /verifiëren aan primaire bron/);
});

test('provider config comes only from explicit file, never inherited harness variables', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vto-config-'));
  try {
    writeFileSync(join(dir, '.env'), 'BASE_MODEL=file-model\nAZURE_OPENAI_ENDPOINT=https://file.openai.azure.com\n');
    const config = loadProviderConfig(join(dir, '.env'));
    assert.equal(config.BASE_MODEL, 'file-model');
    assert.equal(config.AZURE_OPENAI_ENDPOINT, 'https://file.openai.azure.com');
    assert.equal(config.AZURE_OPENAI_BASE_URL, undefined);
    assert.equal(config.AZURE_OPENAI_API_KEY, undefined);
    assert.deepEqual(loadProviderConfig(join(dir, 'missing')), {});
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('query parameters are bound and continuation is signed and filter-bound', async () => {
  const mock = mockCosmos({ next: 'cloud-token' });
  const adapter = createIntegrations({ config: {}, cosmosClient: mock.client });
  const result = await adapter.listTopics({ search: "' OR true", category: 'Vennootschapsbelasting' });
  assert.equal(result.topics.length, 1);
  assert.ok(result.nextCursor);
  assert.ok(result.categories.includes('Overig'));
  const query = mock.calls[0];
  assert.match(query.spec.query, /ORDER BY c\._ts DESC/);
  assert.equal(query.options.enableQueryControl, true);
  assert.ok(!query.spec.query.includes("' OR true"));
  assert.equal(query.spec.parameters.find(p => p.name === '@search').value, "' OR true");
  assert.ok(query.spec.parameters.find(p => p.name === '@domains').value.includes('Vpb'));
  await adapter.listTopics({ search: "' OR true", category: 'Vennootschapsbelasting', cursor: result.nextCursor });
  assert.equal(mock.calls.at(-1).options.continuationToken, 'cloud-token');
  await assert.rejects(adapter.listTopics({ cursor: result.nextCursor }), /paginaverwijzing/);
  await assert.rejects(adapter.listTopics({ cursor: result.nextCursor + 'tampered' }), /paginaverwijzing/);
});

test('date range is inclusive, uses source fallback and binds both boundaries to cursors', async () => {
  const mock = mockCosmos({ next: 'date-token' });
  const adapter = createIntegrations({ config: {}, cosmosClient: mock.client });
  const filters = { from: '2026-09-07', to: '2026-09-13' };
  const result = await adapter.listTopics(filters);
  const query = mock.calls[0].spec;
  assert.ok(query.query.includes(' >= @from'));
  assert.ok(query.query.includes(' <= @to'));
  assert.ok(query.query.includes('DateTimeToTimestamp'));
  assert.ok(query.query.indexOf('c.publication_date') < query.query.indexOf('c.date_captured'));
  assert.ok(query.query.indexOf('c.date_captured') < query.query.indexOf('c.created_at'));
  assert.equal(query.parameters.find(p => p.name === '@from').value, filters.from);
  assert.equal(query.parameters.find(p => p.name === '@to').value, filters.to);
  assert.ok(!query.query.includes(filters.from));
  await adapter.listTopics({ ...filters, cursor: result.nextCursor });
  assert.equal(mock.calls.at(-1).options.continuationToken, 'date-token');
  await assert.rejects(adapter.listTopics({ ...filters, from: '2026-09-08', cursor: result.nextCursor }), /paginaverwijzing/);
  await assert.rejects(adapter.listTopics({ ...filters, to: '2026-09-12', cursor: result.nextCursor }), /paginaverwijzing/);
  await assert.rejects(adapter.listTopics({ cursor: result.nextCursor }), /paginaverwijzing/);
});

test('date bounds require both valid calendar days in chronological order', async () => {
  const mock = mockCosmos();
  const adapter = createIntegrations({ config: {}, cosmosClient: mock.client });
  for (const filters of [
    { from: '2026-09-10' }, { to: '2026-09-10' },
    { from: '2026-02-30', to: '2026-03-01' }, { from: '2026-02-29', to: '2026-03-01' },
    { from: '2026-9-1', to: '2026-09-10' }, { from: '2026-09-11', to: '2026-09-10' },
    { from: ['2026-09-10'], to: '2026-09-10' }, { from: "2026-09-10' OR true", to: '2026-09-11' },
  ]) await assert.rejects(adapter.listTopics(filters), error => error.status === 400 && adapter.isSafeProviderError(error));
  assert.equal(mock.calls.length, 0);
  await adapter.listTopics({ from: '2024-02-29', to: '2024-02-29' });
  await adapter.listTopics();
});

test('topic date uses recorded calendar day and skips invalid dates through all fallbacks', () => {
  assert.equal(mapQueueTopic({ ...doc, publication_date: '2026-09-10T00:30:00+02:00' }).date, '2026-09-10T00:00:00.000Z');
  assert.equal(mapQueueTopic({ ...doc, publication_date: '2026-09-10T23:59:59.123456+00:00' }).date, '2026-09-10T00:00:00.000Z');
  assert.equal(mapQueueTopic({ ...doc, publication_date: '2026-02-30' }).date, '2026-01-02T00:00:00.000Z');
  assert.equal(mapQueueTopic({ ...doc, publication_date: '', date_captured: null, created_at: '2026-09-09' }).date, '2026-09-09T00:00:00.000Z');
  assert.equal(mapQueueTopic({ ...doc, publication_date: 'invalid', date_captured: null, created_at: null }).date, null);
});

test('point read uses inspected id partition and unknown IDs return null', async () => {
  const mock = mockCosmos();
  const adapter = createIntegrations({ config: {}, cosmosClient: mock.client });
  assert.equal((await adapter.getTopic(mapQueueTopic(doc).id)).title, doc.title);
  assert.deepEqual(mock.calls[0], { id: doc.id, partition: doc.id });
  assert.equal(await adapter.getTopic('invalid'), null);
  assert.equal(await adapter.getTopic('queue:bWlzc2luZw'), null);
});

test('cloud failure is sanitized and unavailable configuration is honest', async () => {
  const mock = mockCosmos({ failure: true });
  const adapter = createIntegrations({ config: {}, cosmosClient: mock.client });
  await assert.rejects(adapter.listTopics(), error => !error.message.includes('secret') && error.status === 503);
  const health = await adapter.getHealth();
  assert.equal(health.data.connected, false);
  assert.equal(health.ai.configured, false);
  assert.equal(health.voice.provider, 'browser');
  assert.equal(health.voice.configured, false);
  assert.equal(await adapter.synthesizeSpeech({ text: 'Hallo' }), null);
});

test('search denial does not erase topic citation and stops repeated denied requests', async () => {
  let calls = 0;
  const adapter = createIntegrations({ config: { AZ_SEARCH_ENDPOINT: 'https://search.example.test', AZ_SEARCH_API_KEY: 'test', AZ_SEARCH_INDEX: 'index' }, fetchImpl: async () => { calls++; return new Response('{}', { status: 403 }); } });
  const topic = mapQueueTopic(doc);
  for (let i = 0; i < 2; i++) {
    const sources = await adapter.getEvidence(topic);
    assert.equal(sources.length, 1);
    assert.equal(sources[0].id, topic.id);
    assert.equal(sources[0].url, topic.sourceUrl);
  }
  assert.equal(calls, 1);
});

test('search enrichment accepts only bounded upstream HTTP sources', async () => {
  const adapter = createIntegrations({ config: { AZ_SEARCH_ENDPOINT: 'https://search.example.test', AZ_SEARCH_API_KEY: 'test', AZ_SEARCH_INDEX: 'index' }, fetchImpl: async () => Response.json({ value: [
    { title: 'Safe source', url: 'https://example.test/other', content: 'Source excerpt' },
    { title: 'Unsafe', url: 'javascript:alert(1)', content: 'Ignored' },
    { title: 'Duplicate', url: doc.url_or_path, content: 'Duplicate' },
  ] }) });
  const sources = await adapter.getEvidence(mapQueueTopic(doc));
  assert.equal(sources.length, 2);
  assert.match(sources[1].id, /^search:/);
  assert.equal(sources[1].excerpt, 'Source excerpt');
});

for (const version of ['v1', '2024-12-01-preview']) test('uses explicit Azure ' + version + ' model route and structured response', async () => {
  let seen;
  const adapter = createIntegrations({ config: { ...ai, AZURE_OPENAI_API_VERSION: version }, fetchImpl: async (url, options) => {
    seen = { url, options, body: JSON.parse(options.body) };
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{"text":"Getoetst","citationIds":["source-1"]}' } }] });
  } });
  assert.deepEqual(await adapter.generateJson({ system: 'JSON object', user: 'Question' }), { text: 'Getoetst', citationIds: ['source-1'] });
  assert.match(seen.url, version === 'v1' ? /\/openai\/v1\/chat\/completions$/ : /\/deployments\/provided-model\/chat\/completions\?api-version=2024-12-01-preview$/);
  assert.equal(seen.options.headers['api-key'], 'test-key');
  assert.equal(seen.body.model, 'provided-model');
  assert.deepEqual(seen.body.response_format, { type: 'json_object' });
});

test('invalid model JSON and raw provider errors never escape', async () => {
  for (const response of [Response.json({ choices: [{ message: { content: '[]' } }] }), new Response('raw-secret-upstream', { status: 500 })]) {
    const adapter = createIntegrations({ config: ai, fetchImpl: async () => response });
    await assert.rejects(adapter.generateJson({ system: 'JSON', user: 'Question' }), error => error.status === 503 && !error.message.includes('raw-secret'));
  }
});

test('prefers explicit fast deployment and sanitizes upstream status-bearing exceptions', async () => {
  let seen;
  const adapter = createIntegrations({ config: { ...ai, FAST_MODEL: 'verified-fast' }, fetchImpl: async (url) => { seen = url; throw Object.assign(Error('private-provider-detail'), { status: 503 }); } });
  assert.equal((await adapter.getHealth()).ai.deployment, 'verified-fast');
  await assert.rejects(adapter.generateJson({ system: 'JSON', user: 'Question' }), error => !error.message.includes('private-provider-detail'));
  assert.match(seen, /deployments\/verified-fast\//);
});

test('analyzed Tax App talking points and follow-up questions both survive mapping', () => {
  const topic = mapQueueTopic({ ...doc, vto_talking_points: ['Bespreek de reikwijdte.'], follow_up_questions: ['Is aanvullend onderzoek nodig?'], client_impact: 'Mogelijke gevolgen', confidence_note: 'Broncontrole nodig' });
  assert.deepEqual(topic.questions, ['Bespreek de reikwijdte.', 'Is aanvullend onderzoek nodig?']);
  assert.match(topic.context, /VTO-bespreekpunten:/);
  assert.match(topic.context, /Opvolgvragen:/);
  assert.match(topic.context, /Onzekerheden volgens Tax App:/);
});

test('speech requires actual MP3 rather than a successful JSON response', async () => {
  const config = { ...ai, AZURE_OPENAI_TTS_DEPLOYMENT: 'speech-deployment' };
  const good = createIntegrations({ config, fetchImpl: async () => new Response(Buffer.from([0xff, 0xfb, 0, 0]), { headers: { 'content-type': 'audio/mpeg' } }) });
  assert.ok(Buffer.isBuffer(await good.synthesizeSpeech({ text: 'Hallo', agent: 'chair' })));
  const bad = createIntegrations({ config, fetchImpl: async () => Response.json({ error: 'not audio' }) });
  assert.equal(await bad.synthesizeSpeech({ text: 'Hallo', agent: 'chair' }), null);
});

test('explicit configured local voice takes precedence over Azure and returns local WAV', async () => {
  const wav = Buffer.from('RIFF0000WAVE');
  const config = { ...ai, VTO_LOCAL_VOICE: 'true', AZURE_OPENAI_TTS_DEPLOYMENT: 'cloud-speech' };
  const controller = new AbortController();
  let request, cloudCalls = 0;
  const adapter = createIntegrations({ config, fetchImpl: async () => { cloudCalls++; throw Error('cloud must not be called'); }, localVoiceAdapter: {
    localVoiceStatus: received => { assert.equal(received, config); return { configured: true, message: 'Lokale Nederlandse stemmen beschikbaar.' }; },
    synthesizeLocalSpeech: async options => { request = options; return wav; },
  } });
  const health = await adapter.getHealth();
  assert.equal(health.voice.provider, 'local');
  assert.equal(health.voice.configured, true);
  assert.equal(await adapter.synthesizeSpeech({ text: ' Hallo ', agent: 'analyst', signal: controller.signal }), wav);
  assert.deepEqual(request, { text: 'Hallo', agent: 'analyst', signal: controller.signal, config });
  assert.equal(cloudCalls, 0);
});

test('local synthesis failure never silently sends text to Azure', async () => {
  for (const fail of [false, true]) {
    let cloudCalls = 0;
    const adapter = createIntegrations({ config: { ...ai, VTO_LOCAL_VOICE: 'true', AZURE_OPENAI_TTS_DEPLOYMENT: 'cloud-speech' }, fetchImpl: async () => { cloudCalls++; }, localVoiceAdapter: {
      localVoiceStatus: () => ({ configured: true }),
      synthesizeLocalSpeech: async () => { if (fail) throw Error('private local detail'); return null; },
    } });
    assert.equal(await adapter.synthesizeSpeech({ text: 'Hallo', agent: 'chair' }), null);
    assert.equal(cloudCalls, 0);
  }
});

test('local voice needs the explicit string flag and reports readiness dynamically', async () => {
  for (const flag of [undefined, false, 'false', true]) {
    let localCalls = 0;
    const adapter = createIntegrations({ config: { VTO_LOCAL_VOICE: flag }, localVoiceAdapter: {
      localVoiceStatus: () => { localCalls++; return { configured: true }; }, synthesizeLocalSpeech: async () => Buffer.from('audio'),
    } });
    assert.equal((await adapter.getHealth()).voice.provider, 'browser');
    assert.equal(await adapter.synthesizeSpeech({ text: 'Hallo' }), null);
    assert.equal(localCalls, 0);
  }
  let ready = false;
  const adapter = createIntegrations({ config: { ...ai, VTO_LOCAL_VOICE: 'true', AZURE_OPENAI_TTS_DEPLOYMENT: 'cloud-speech' }, localVoiceAdapter: {
    localVoiceStatus: () => ({ configured: ready }), synthesizeLocalSpeech: async () => null,
  } });
  assert.equal((await adapter.getHealth()).voice.provider, 'azure');
  ready = true;
  assert.equal((await adapter.getHealth()).voice.provider, 'local');
});

test('cancelled or empty local speech does not start synthesis', async () => {
  let localCalls = 0;
  const adapter = createIntegrations({ config: { VTO_LOCAL_VOICE: 'true' }, localVoiceAdapter: {
    localVoiceStatus: () => ({ configured: true }), synthesizeLocalSpeech: async () => { localCalls++; return Buffer.from('audio'); },
  } });
  const controller = new AbortController(); controller.abort();
  assert.equal(await adapter.synthesizeSpeech({ text: 'Hallo', signal: controller.signal }), null);
  assert.equal(await adapter.synthesizeSpeech({ text: '   ' }), null);
  assert.equal(localCalls, 0);
});

test('generation respects caller cancellation', async () => {
  const controller = new AbortController(); controller.abort();
  const adapter = createIntegrations({ config: ai, fetchImpl: async (_url, { signal }) => { signal.throwIfAborted(); } });
  await assert.rejects(adapter.generateJson({ system: 'JSON', user: 'Question', signal: controller.signal }), { name: 'AbortError' });
});
