import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { CosmosClient } from '@azure/cosmos';
import { localVoiceStatus, synthesizeLocalSpeech } from './local-voice.mjs';

const PAGE_SIZE = 24;
const SAFE_ERROR = Symbol('safe-provider-error');
export const isSafeProviderError = error => Boolean(error?.[SAFE_ERROR]);
const CATEGORY_NAMES = Object.freeze({
  Vpb: 'Vennootschapsbelasting', 'IB-Lh': 'Inkomsten- en loonbelasting', VAT: 'Btw',
  customs_excise: 'Douane en accijnzen', Customs: 'Douane', TP: 'Transfer pricing',
  International: 'Internationaal', 'International corporate tax': 'Internationale vennootschapsbelasting',
  'Sector & special taxes': 'Sectorale en bijzondere belastingen',
});
const cleanText = (value, max = 12000) => typeof value === 'string'
  ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max) : '';
const strings = (value, max = 12) => (Array.isArray(value) ? value : [value])
  .map(item => cleanText(item, 1500)).filter(Boolean).slice(0, max);
export const categoryName = value => CATEGORY_NAMES[cleanText(value, 100)] || cleanText(value, 100) || 'Overig';
export function safeUrl(value) {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}
function validDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value < '0001-01-01') return false;
  const timestamp = Date.parse(value + 'T00:00:00.000Z');
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
}
function dateValue(...values) {
  for (const value of values) {
    const day = typeof value === 'string' ? value.slice(0, 10) : '';
    if (validDay(day)) return day + 'T00:00:00.000Z';
  }
  return null;
}
function dateBound(value, label) {
  if (value === undefined || value === '') return '';
  if (!validDay(value)) throw safeError(label + ' moet een geldige datum in de vorm JJJJ-MM-DD zijn.', 400);
  return value;
}
// Use the recorded calendar day, independent of timestamp offset or browser timezone.
const TOPIC_DAY_SQL = ['publication_date', 'date_captured', 'created_at'].reduceRight((fallback, field) => {
  const day = 'SUBSTRING(c.' + field + ', 0, 10)';
  return 'IIF(IS_STRING(c.' + field + ') AND IS_DEFINED(DateTimeToTimestamp(CONCAT(' + day + ', "T00:00:00.0000000Z"))), ' + day + ', ' + fallback + ')';
}, 'null');
function safeError(message, status = 503) {
  const error = new Error(message);
  error.status = status;
  error[SAFE_ERROR] = true;
  return error;
}
export function loadProviderConfig(path = new URL('../.env', import.meta.url)) {
  // File-only configuration prevents inherited harness credentials/endpoints from receiving source data.
  try { return parseEnv(readFileSync(path, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return {};
    throw safeError('De lokale providerconfiguratie kan niet worden gelezen.');
  }
}
export function mapQueueTopic(doc) {
  const id = cleanText(doc?.id, 512);
  const title = cleanText(doc?.title, 700);
  if (!id || !title) return null;
  const discussionQuestions = [...new Set([...strings(doc.vto_talking_points), ...strings(doc.follow_up_questions), ...strings(doc.questions)])].slice(0, 18);
  const contextParts = [
    doc.what_it_means && 'Betekenis volgens Tax App: ' + cleanText(doc.what_it_means, 5000),
    doc.technical_analysis && 'Tax App-analyse (verifiëren aan primaire bron): ' + cleanText(doc.technical_analysis, 10000),
    doc.importance_summary && 'Inschatting relevantie: ' + cleanText(doc.importance_summary, 3000),
    doc.client_impact && 'Mogelijke cliëntimpact volgens Tax App: ' + cleanText(doc.client_impact, 3000),
    doc.confidence_note && 'Onzekerheden volgens Tax App: ' + cleanText(doc.confidence_note, 1500),
    strings(doc.vto_talking_points).length && 'VTO-bespreekpunten: ' + strings(doc.vto_talking_points).join('; '),
    strings(doc.follow_up_questions).length && 'Opvolgvragen: ' + strings(doc.follow_up_questions).join('; '),
    strings(doc.legal_references).length && 'Juridische verwijzingen volgens Tax App (te verifiëren): ' + strings(doc.legal_references).join('; '),
  ].filter(Boolean);
  return {
    id: 'queue:' + Buffer.from(id).toString('base64url'), title,
    summary: cleanText(doc.one_line_summary, 6000), category: categoryName(doc.domain),
    date: dateValue(doc.publication_date, doc.date_captured, doc.created_at),
    sourceUrl: safeUrl(doc.url_or_path), sourceLabel: cleanText(doc.source_name, 200) || 'Tax App',
    questions: discussionQuestions.length ? discussionQuestions : [
      'Wat is de kern van deze ontwikkeling en welke bron bevestigt dit?',
      'Voor welke cliënten of dossiers kan dit relevant zijn?',
      'Wat moeten we verifiëren voordat we een conclusie of actie vastleggen?',
    ],
    followUps: strings(doc.recommended_action),
    tags: [...new Set(strings([doc.jurisdiction, doc.domain, doc.primary_topic, doc.status, doc.importance_level], 8))],
    ...(contextParts.length ? { context: contextParts.join('\n\n') } : {}),
  };
}
function rawTopicId(id) {
  if (typeof id !== 'string' || !/^queue:[A-Za-z0-9_-]{1,700}$/.test(id)) return null;
  const encoded = id.slice(6), decoded = Buffer.from(encoded, 'base64url').toString('utf8');
  return decoded && Buffer.from(decoded).toString('base64url') === encoded && !/[\u0000-\u001f]/.test(decoded) ? decoded : null;
}
function baseEndpoint(value) {
  const url = safeUrl(value);
  if (!url || !url.startsWith('https://')) return null;
  const parsed = new URL(url);
  if (parsed.search || parsed.hash) return null;
  return url.replace(/\/+$/, '');
}
function modelUrl(config, operation = 'chat/completions', deployment = config.FAST_MODEL || config.BASE_MODEL) {
  const root = baseEndpoint(config.AZURE_OPENAI_ENDPOINT || config.AZURE_OPENAI_BASE_URL);
  if (!root || !deployment) return null;
  const version = config.AZURE_OPENAI_API_VERSION || '2024-12-01-preview';
  if (version === 'v1') return root.replace(/\/openai(?:\/v1)?$/, '') + '/openai/v1/' + operation;
  return root.replace(/\/openai$/, '') + '/openai/deployments/' + encodeURIComponent(deployment)
    + '/' + operation + '?api-version=' + encodeURIComponent(version);
}
function boundedSignal(signal, timeout = 90000) {
  return signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout);
}

export function createIntegrations({ config = loadProviderConfig(), cosmosClient, fetchImpl = globalThis.fetch, now = Date.now, localVoiceAdapter = { localVoiceStatus, synthesizeLocalSpeech } } = {}) {
  const configured = Boolean(config.AZURE_COSMOS_ENDPOINT && config.AZURE_COSMOS_KEY && config.AZURE_COSMOS_DATABASE_NAME);
  const client = cosmosClient || (configured ? new CosmosClient({
    endpoint: config.AZURE_COSMOS_ENDPOINT, key: config.AZURE_COSMOS_KEY,
    connectionPolicy: { requestTimeout: 20000, retryOptions: { maxRetryAttemptCount: 2, maxWaitTimeInSeconds: 5 } },
  }) : null);
  const database = client?.database(config.AZURE_COSMOS_DATABASE_NAME);
  const queue = database?.container(config.AZURE_COSMOS_CONTAINER_QUEUE_ITEMS || 'taxapp');
  const articles = database?.container(config.AZURE_COSMOS_REGULATION_CONTAINER || 'Articles');
  const signals = database?.container(config.AZURE_COSMOS_CHARLES_WEEKLY_SIGNAL_CONTAINER || 'CharlesWeeklySignals');
  const cursorKey = randomBytes(32);
  let categoryCache = { expires: 0, values: [] }, healthCache = { expires: 0, connected: false };
  let searchUnavailable = false;
  const deployment = cleanText(config.FAST_MODEL || config.BASE_MODEL, 120);
  const aiConfigured = Boolean(config.AZURE_OPENAI_API_KEY && modelUrl(config));
  const azureVoiceConfigured = Boolean(aiConfigured && config.AZURE_OPENAI_TTS_DEPLOYMENT);
  function getLocalVoiceStatus() {
    if (config.VTO_LOCAL_VOICE !== 'true') return { configured: false };
    try {
      const status = localVoiceAdapter.localVoiceStatus(config);
      return { configured: status?.configured === true, message: cleanText(status?.message, 300) };
    } catch { return { configured: false }; }
  }

  function encodeCursor(token, search, category, from, to) {
    const payload = Buffer.from(JSON.stringify({ token, search, category, from, to })).toString('base64url');
    return payload + '.' + createHmac('sha256', cursorKey).update(payload).digest('base64url');
  }
  function decodeCursor(cursor, search, category, from, to) {
    if (!cursor) return undefined;
    if (typeof cursor !== 'string' || cursor.length > 8192) throw safeError('Ongeldige paginaverwijzing. Laad de onderwerpen opnieuw.', 400);
    try {
      const [payload, signature, extra] = cursor.split('.');
      const expected = createHmac('sha256', cursorKey).update(payload).digest();
      const actual = Buffer.from(signature || '', 'base64url');
      if (extra || actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error();
      const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      if (data.search !== search || data.category !== category || data.from !== from || data.to !== to || typeof data.token !== 'string') throw new Error();
      return data.token;
    } catch { throw safeError('Deze paginaverwijzing is verlopen. Laad de onderwerpen opnieuw.', 400); }
  }
  async function categories() {
    if (categoryCache.expires > now()) return categoryCache.values;
    try {
      const response = await queue.items.query({ query: 'SELECT DISTINCT VALUE IIF(IS_STRING(c.domain), c.domain, @empty) FROM c WHERE c.doc_type = @type', parameters: [{ name: '@type', value: 'queue_item' }, { name: '@empty', value: '' }] }, { maxItemCount: 100 }).fetchAll();
      const values = [...new Set(response.resources.map(categoryName))].sort((a, b) => a.localeCompare(b, 'nl'));
      categoryCache = { expires: now() + 300000, values };
      return values;
    } catch { return categoryCache.values; }
  }
  async function getHealth() {
    if (queue && healthCache.expires <= now()) {
      try { await queue.read(); healthCache = { expires: now() + 30000, connected: true }; }
      catch { healthCache = { expires: now() + 10000, connected: false }; }
    }
    const local = getLocalVoiceStatus();
    return {
      status: 'ok',
      data: { configured, connected: healthCache.connected, ...(!healthCache.connected ? { message: configured ? 'Tax App is momenteel niet bereikbaar.' : 'Configureer Cosmos DB in het lokale .env-bestand.' } : {}) },
      ai: { configured: aiConfigured, deployment },
      voice: local.configured
        ? { provider: 'local', configured: true, message: local.message || 'Lokale Nederlandstalige spraak is beschikbaar.' }
        : { provider: azureVoiceConfigured ? 'azure' : 'browser', configured: azureVoiceConfigured, message: azureVoiceConfigured ? 'Azure-spraak is geconfigureerd; beschikbaarheid wordt bij afspelen gecontroleerd.' : 'Geen lokale of Azure-spraak beschikbaar. Browserstemmen zijn afhankelijk van dit apparaat.' },
    };
  }
  async function listTopics({ search = '', category = '', cursor, from = '', to = '' } = {}) {
    if (!queue) throw safeError('Tax App is nog niet geconfigureerd.');
    search = cleanText(search, 250); category = cleanText(category, 100);
    from = dateBound(from, 'Van'); to = dateBound(to, 'Tot en met');
    if (Boolean(from) !== Boolean(to)) throw safeError('Geef zowel een begindatum als een einddatum op.', 400);
    if (from && to && from > to) throw safeError('De begindatum mag niet na de einddatum liggen.', 400);
    const continuationToken = decodeCursor(cursor, search, category, from, to);
    const clauses = ['c.doc_type = @type', 'IS_STRING(c.title)'];
    const parameters = [{ name: '@type', value: 'queue_item' }];
    if (from) { clauses.push(TOPIC_DAY_SQL + ' >= @from'); parameters.push({ name: '@from', value: from }); }
    if (to) { clauses.push(TOPIC_DAY_SQL + ' <= @to'); parameters.push({ name: '@to', value: to }); }
    if (search) {
      clauses.push('(CONTAINS(c.title, @search, true) OR CONTAINS(c.one_line_summary, @search, true) OR CONTAINS(c.domain, @search, true))');
      parameters.push({ name: '@search', value: search });
    }
    if (category) {
      const rawCategories = [...new Set([category, ...Object.entries(CATEGORY_NAMES).filter(([, label]) => label === category).map(([key]) => key)])];
      if (category === 'Overig') clauses.push('(NOT IS_STRING(c.domain) OR c.domain = @empty OR c.domain = @other)');
      else clauses.push('ARRAY_CONTAINS(@domains, c.domain)');
      if (category === 'Overig') parameters.push({ name: '@empty', value: '' }, { name: '@other', value: 'Overig' });
      else parameters.push({ name: '@domains', value: rawCategories });
    }
    try {
      const iterator = queue.items.query({ query: 'SELECT * FROM c WHERE ' + clauses.join(' AND ') + ' ORDER BY c._ts DESC', parameters }, { maxItemCount: PAGE_SIZE, continuationToken, enableQueryControl: true, continuationTokenLimitInKB: 2 });
      let response;
      for (let attempt = 0; attempt < 4; attempt++) {
        response = await iterator.fetchNext();
        if (response.resources.length || !response.continuationToken) break;
      }
      const topics = response.resources.map(mapQueueTopic).filter(Boolean);
      const observedCategories = await categories();
      return { topics, categories: [...new Set([...observedCategories, ...topics.map(topic => topic.category)])].sort((a, b) => a.localeCompare(b, 'nl')), nextCursor: response.continuationToken ? encodeCursor(response.continuationToken, search, category, from, to) : null };
    } catch { throw safeError('De onderwerpen konden niet worden geladen. Controleer de Tax App-verbinding.'); }
  }
  async function getTopic(id) {
    const rawId = rawTopicId(id);
    if (!rawId) return null;
    if (!queue) throw safeError('Tax App is nog niet geconfigureerd.');
    try {
      const { resource } = await queue.item(rawId, rawId).read();
      return resource?.doc_type === 'queue_item' ? mapQueueTopic(resource) : null;
    } catch (error) {
      if (error.code === 404 || error.statusCode === 404) return null;
      throw safeError('Dit onderwerp kon niet uit Tax App worden geladen.');
    }
  }
  async function getEvidence(topic) {
    const evidence = [{ id: topic.id, title: cleanText(topic.title, 700), url: safeUrl(topic.sourceUrl), excerpt: [topic.summary ? 'Tax App-bronsamenvatting (primaire brontekst niet opgehaald): ' + cleanText(topic.summary, 6000) : '', cleanText(topic.context, 20000)].filter(Boolean).join('\n\n') || 'Alleen titel en bronverwijzing beschikbaar; broninhoud niet geverifieerd.' }];
    // Supplemental metadata is optional: a search outage must never erase the selected topic.
    if (articles && topic.sourceUrl) {
      try {
        const response = await articles.items.query({ query: 'SELECT TOP 1 c.id, c.title, c.url, c.published_at FROM c WHERE c.url = @url', parameters: [{ name: '@url', value: topic.sourceUrl }] }, { maxItemCount: 1 }).fetchNext();
        const article = response.resources[0];
        if (article?.title) evidence[0].title = cleanText(article.title, 700);
      } catch { /* The queue source remains usable without article metadata. */ }
    }
    const rawId = rawTopicId(topic.id);
    if (signals && rawId) {
      try {
        const response = await signals.items.query({ query: 'SELECT TOP 2 s.id, s.signal_headline, s.signal_summary FROM c JOIN s IN c.inventory WHERE ARRAY_CONTAINS(s.evidence_development_ids, @id)', parameters: [{ name: '@id', value: rawId }] }, { maxItemCount: 2 }).fetchNext();
        for (const item of response.resources) if (item.id && item.signal_headline) evidence.push({ id: 'signal:' + Buffer.from(String(item.id)).toString('base64url'), title: 'AI-signaal: ' + cleanText(item.signal_headline, 600), url: null, excerpt: 'Afgeleid Charles-signaal; geen primaire of onafhankelijk bevestigende bron. ' + cleanText(item.signal_summary, 2500) });
      } catch { /* Signal context is optional and never presented as a primary source. */ }
    }
    const searchRoot = baseEndpoint(config.AZ_SEARCH_ENDPOINT);
    if (searchRoot && config.AZ_SEARCH_API_KEY && config.AZ_SEARCH_INDEX && !searchUnavailable) {
      try {
        const response = await fetchImpl(searchRoot + '/indexes/' + encodeURIComponent(config.AZ_SEARCH_INDEX) + '/docs/search?api-version=2024-07-01', {
          method: 'POST', headers: { 'api-key': config.AZ_SEARCH_API_KEY, 'content-type': 'application/json' }, signal: boundedSignal(undefined, 10000),
          body: JSON.stringify({ search: cleanText(topic.title, 250), queryType: 'simple', searchMode: 'any', top: 3 }),
        });
        if (response.status === 401 || response.status === 403) searchUnavailable = true;
        if (response.ok) {
          const results = await response.json();
          for (const item of (results.value || []).slice(0, 3)) {
            const url = safeUrl(item.url || item.source_url || item.metadata_storage_path);
            const title = cleanText(item.title || item.document_title, 700);
            const excerpt = cleanText(item.content || item.text || item.chunk || item.summary, 3500);
            if (!url || !title || !excerpt || evidence.some(source => source.url === url)) continue;
            const id = 'search:' + createHmac('sha256', 'vto-source-id').update(url).digest('hex').slice(0, 24);
            evidence.push({ id, title, url, excerpt });
          }
        }
      } catch { /* Search is optional; model grounding retains explicit source limitations. */ }
    }
    return evidence.slice(0, 6);
  }
  async function generateJson({ system, user, signal } = {}) {
    if (!aiConfigured) throw safeError('Azure OpenAI is nog niet geconfigureerd.');
    if (typeof system !== 'string' || typeof user !== 'string' || system.length + user.length > 100000) throw safeError('De gesprekscontext is te groot of ongeldig.', 400);
    try {
      const response = await fetchImpl(modelUrl(config), {
        method: 'POST', headers: { 'api-key': config.AZURE_OPENAI_API_KEY, 'content-type': 'application/json' }, signal: boundedSignal(signal),
        body: JSON.stringify({ model: deployment, messages: [{ role: 'system', content: system }, { role: 'user', content: user }], response_format: { type: 'json_object' }, max_completion_tokens: 2400 }),
      });
      if (!response.ok) throw safeError(response.status === 429 ? 'Azure OpenAI is tijdelijk druk. Probeer het later opnieuw.' : 'Azure OpenAI kon deze gespreksronde niet uitvoeren.');
      const body = await response.json();
      if (body.choices?.[0]?.finish_reason === 'length') throw safeError('Het AI-antwoord werd afgebroken. Probeer een kortere vraag.');
      const content = body.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || content.length > 100000) throw new Error();
      const value = JSON.parse(content);
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
      return value;
    } catch (error) {
      if (signal?.aborted) throw new DOMException('Het gesprek is gestopt.', 'AbortError');
      if (isSafeProviderError(error)) throw error;
      throw safeError('Azure OpenAI gaf geen bruikbaar JSON-antwoord of reageerde niet op tijd.');
    }
  }
  async function synthesizeSpeech({ text, agent, signal } = {}) {
    const input = cleanText(text, 6000);
    if (!input || signal?.aborted) return null;
    if (getLocalVoiceStatus().configured) {
      try { return await localVoiceAdapter.synthesizeLocalSpeech({ text: input, agent, signal, config }); }
      catch { return null; }
    }
    if (!azureVoiceConfigured) return null;
    const voices = { chair: 'nova', analyst: 'onyx', challenger: 'shimmer', practitioner: 'echo' };
    try {
      const response = await fetchImpl(modelUrl(config, 'audio/speech', config.AZURE_OPENAI_TTS_DEPLOYMENT), {
        method: 'POST', headers: { 'api-key': config.AZURE_OPENAI_API_KEY, 'content-type': 'application/json' }, signal: boundedSignal(signal, 45000),
        body: JSON.stringify({ model: config.AZURE_OPENAI_TTS_DEPLOYMENT, input, voice: voices[agent] || 'nova', response_format: 'mp3' }),
      });
      if (!response.ok || !/^(audio\/mpeg|audio\/mp3|application\/octet-stream)(;|$)/i.test(response.headers.get('content-type') || '')) return null;
      const bytes = Buffer.from(await response.arrayBuffer());
      const mp3 = bytes.subarray(0, 3).toString() === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0);
      return mp3 && bytes.length < 12000000 ? bytes : null;
    } catch { return null; }
  }
  return { getHealth, listTopics, getTopic, getEvidence, generateJson, synthesizeSpeech, isSafeProviderError };
}
let singleton;
const integration = () => singleton ||= createIntegrations();
export const getHealth = (...args) => integration().getHealth(...args);
export const listTopics = (...args) => integration().listTopics(...args);
export const getTopic = (...args) => integration().getTopic(...args);
export const getEvidence = (...args) => integration().getEvidence(...args);
export const generateJson = (...args) => integration().generateJson(...args);
export const synthesizeSpeech = (...args) => integration().synthesizeSpeech(...args);
