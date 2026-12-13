import { CosmosClient } from '@azure/cosmos';
import { createHash, randomUUID } from 'node:crypto';

export class CloudError extends Error {
  constructor(status, message) { super(message); this.name = 'CloudError'; this.status = status; }
}
class Conflict extends Error {}
const missing = () => new CloudError(404, 'Dit overleg is niet gevonden.');
const busy = () => new CloudError(409, 'De gegevens zijn gewijzigd. Probeer het opnieuw.');
const copy = (value) => structuredClone(value);
const clean = (doc) => Object.fromEntries(Object.entries(doc).filter(([key]) => !key.startsWith('_')));
const sessionSummary = ({ id, title, createdAt, updatedAt, status, runStatus }) => ({ id, title, createdAt, updatedAt, status, runStatus });
const agendaSummary = ({ id, title, focus, createdAt, updatedAt, runStatus, currentIndex, sessionIds, error }) => ({ id, title, focus, createdAt, updatedAt, runStatus, currentIndex, sessionIds, error });

/** Uses only the configured application container; never provisions resources. */
export function createCloudStore({ config = {}, client, now = Date.now, maxRetries = 5 } = {}) {
  const containerName = config.AZURE_COSMOS_VTO_CONTAINER || 'AgenticVTO';
  const workspaceId = config.VTO_WORKSPACE_ID || 'default';
  const reserved = ['taxapp', 'Articles', 'CharlesWeeklySignals', config.AZURE_COSMOS_CONTAINER_QUEUE_ITEMS,
    config.AZURE_COSMOS_REGULATION_CONTAINER, config.AZURE_COSMOS_CHARLES_WEEKLY_SIGNAL_CONTAINER].filter(Boolean).map((name) => name.toLowerCase());
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(containerName) || reserved.includes(containerName.toLowerCase())) throw new CloudError(503, 'De VTO-opslag moet een afzonderlijke applicatiecontainer gebruiken.');
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(workspaceId)) throw new CloudError(503, 'De werkruimteconfiguratie is ongeldig.');
  if (!client && (!config.AZURE_COSMOS_ENDPOINT || !config.AZURE_COSMOS_KEY || !config.AZURE_COSMOS_DATABASE_NAME)) throw new CloudError(503, 'De VTO-opslag is niet geconfigureerd.');
  const sdk = client || new CosmosClient({ endpoint: config.AZURE_COSMOS_ENDPOINT, key: config.AZURE_COSMOS_KEY,
    connectionPolicy: { requestTimeout: 8000, retryOptions: { maxRetryAttemptCount: 1, maxWaitTimeInSeconds: 1 } } });
  const container = sdk.database(config.AZURE_COSMOS_DATABASE_NAME).container(containerName);
  const stamp = () => new Date(now()).toISOString();
  const wrap = (kind, data, extra = {}) => ({ id: kind + ':' + data.id, workspaceId, kind, schemaVersion: 1, data, ...extra });

  async function readDoc(kind, id, signal) {
    signal?.throwIfAborted();
    try {
      const { resource } = await container.item(kind + ':' + id, workspaceId).read({ abortSignal: signal });
      if (!resource) return null;
      if (resource.workspaceId !== workspaceId || resource.kind !== kind || resource.schemaVersion !== 1 || resource.data?.id !== id || typeof resource._etag !== 'string' || !resource._etag) throw new CloudError(503, 'De VTO-opslag bevat een ongeldige recordindeling.');
      return resource;
    } catch (error) {
      if (error.code === 404 || error.statusCode === 404) return null;
      if (error instanceof CloudError || signal?.aborted) throw error;
      throw new CloudError(503, 'De VTO-opslag is tijdelijk niet beschikbaar.');
    }
  }

  async function listDocs(kind, signal) {
    signal?.throwIfAborted();
    try {
      const { resources } = await container.items.query({ query: 'SELECT TOP 100 * FROM c WHERE c.workspaceId = @workspace AND c.kind = @kind ORDER BY c.data.updatedAt DESC',
        parameters: [{ name: '@workspace', value: workspaceId }, { name: '@kind', value: kind }] }, { partitionKey: workspaceId, maxItemCount: 100, abortSignal: signal }).fetchAll();
      if (resources.some((doc) => doc.workspaceId !== workspaceId || doc.kind !== kind || doc.schemaVersion !== 1)) throw new Error();
      return resources;
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new CloudError(503, 'De VTO-overzichten konden niet worden geladen.');
    }
  }

  const replacement = (doc) => ({ operationType: 'Replace', id: doc.id, ifMatch: doc._etag, resourceBody: clean(doc) });
  const creation = (doc) => ({ operationType: 'Create', resourceBody: clean(doc) });
  const removal = (doc) => ({ operationType: 'Delete', id: doc.id, ifMatch: doc._etag });
  async function batch(operations, signal) {
    signal?.throwIfAborted();
    if (operations.length > 100 || Buffer.byteLength(JSON.stringify(operations)) > 1800000) throw new CloudError(413, 'Dit overleg is te groot voor één veilige opslagbewerking.');
    try {
      const response = await container.items.batch(operations, workspaceId, { abortSignal: signal });
      const codes = [response.code, ...(response.result || response.resource || []).map((item) => item.statusCode)].filter(Number.isFinite);
      if (codes.some((code) => [404, 409, 412].includes(code))) throw new Conflict();
      if (!codes.length || codes.some((code) => code >= 300)) throw new Error();
    } catch (error) {
      if (error instanceof Conflict || [404, 409, 412].includes(error.code || error.statusCode)) throw new Conflict();
      if (signal?.aborted) throw error;
      throw new CloudError(503, 'De VTO-wijziging kon niet veilig worden opgeslagen.');
    }
  }
  async function retry(work) {
    for (let attempt = 0; attempt < maxRetries; attempt += 1) {
      try { return await work(); } catch (error) { if (!(error instanceof Conflict)) throw error; }
    }
    throw busy();
  }
  async function quota(signal) {
    const existing = await readDoc('quota', 'workspace', signal);
    if (existing) return existing;
    const [sessions, agendas] = await Promise.all([listDocs('session', signal), listDocs('agenda', signal)]);
    return wrap('quota', { id: 'workspace', sessions: sessions.length, agendas: agendas.length,
      activeAgendaId: agendas.find((doc) => doc.data.runStatus === 'running')?.data.id || null,
      activeSessions: sessions.filter((doc) => doc.data.runStatus === 'running' && !agendas.some((agenda) => agenda.data.sessionIds.includes(doc.data.id))).map((doc) => doc.data.id) });
  }
  const quotaOperation = (doc) => doc._etag ? replacement(doc) : creation(doc);
  function newSession(topic, title) {
    const date = stamp();
    return { id: randomUUID(), title: title || topic.title, topic: copy(topic), createdAt: date, updatedAt: date,
      status: 'draft', runStatus: 'idle', error: null, notes: '', turns: [], synthesis: null, actions: [], discussionQuestions: [] };
  }
  async function linked(id, signal) { return (await listDocs('agenda', signal)).filter((doc) => doc.data.sessionIds.includes(id)); }
  async function mutate(kind, id, callback) {
    return retry(async () => {
      const doc = await readDoc(kind, id); if (!doc) throw missing();
      const result = callback(doc.data);
      if (result?.then) throw new CloudError(400, 'Opslagbewerkingen moeten synchroon worden toegepast.');
      doc.data.updatedAt = stamp();
      await batch([replacement(doc)]); return copy(doc.data);
    });
  }
  function releaseQuota(q, kind, id) {
    if (kind === 'agenda' && q.data.activeAgendaId === id) q.data.activeAgendaId = null;
    if (kind === 'session') q.data.activeSessions = q.data.activeSessions.filter((value) => value !== id);
  }

  const store = {
    workspaceId, containerName,
    getSession: async (id, { signal } = {}) => (await readDoc('session', id, signal))?.data || null,
    getAgenda: async (id, { signal } = {}) => (await readDoc('agenda', id, signal))?.data || null,
    listSessions: async ({ summary = false } = {}) => (await listDocs('session')).map((doc) => summary ? sessionSummary(doc.data) : doc.data),
    listAgendas: async ({ summary = false } = {}) => (await listDocs('agenda')).map((doc) => summary ? agendaSummary(doc.data) : doc.data),
    mutateSession: (id, callback) => mutate('session', id, callback),
    mutateAgenda: (id, callback) => mutate('agenda', id, callback),
    async createSession(topic, title) {
      const session = newSession(topic, title);
      return retry(async () => {
        const q = await quota(); if (q.data.sessions >= 100) throw new CloudError(409, 'De werkruimte bevat maximaal honderd onderwerpen. Verwijder eerst een oud overleg.');
        q.data.sessions += 1; await batch([quotaOperation(q), creation(wrap('session', session))]); return copy(session);
      });
    },
    async createAgenda(topics, title = 'VTO-agenda', focus = '') {
      if (!Array.isArray(topics) || !topics.length || topics.length > 6 || new Set(topics.map((topic) => topic.id)).size !== topics.length) throw new CloudError(400, 'Kies één tot zes verschillende onderwerpen.');
      const sessions = topics.map((topic) => newSession(topic));
      const date = stamp();
      const agenda = { id: randomUUID(), title, focus, createdAt: date, updatedAt: date, runStatus: 'idle', currentIndex: 0, sessionIds: sessions.map((session) => session.id), error: null };
      return retry(async () => {
        const q = await quota(); if (q.data.sessions + sessions.length > 100 || q.data.agendas >= 100) throw new CloudError(409, 'Verwijder eerst een oud overleg om ruimte te maken voor deze agenda.');
        q.data.sessions += sessions.length; q.data.agendas += 1;
        await batch([quotaOperation(q), ...sessions.map((session) => creation(wrap('session', session))), creation(wrap('agenda', agenda))]);
        return copy(agenda);
      });
    },
    async deleteSession(id) {
      return retry(async () => {
        const [doc, q, links] = await Promise.all([readDoc('session', id), quota(), linked(id)]);
        if (!doc) throw missing();
        if (doc.data.runStatus === 'running' || links.length) throw new CloudError(409, 'Stop het overleg eerst; een gekoppeld onderwerp verwijder je via de volledige VTO-agenda.');
        q.data.sessions = Math.max(0, q.data.sessions - 1); releaseQuota(q, 'session', id);
        await batch([quotaOperation(q), removal(doc)]);
      });
    },
    async deleteAgenda(id) {
      return retry(async () => {
        const [doc, q] = await Promise.all([readDoc('agenda', id), quota()]); if (!doc) throw missing();
        const sessions = await Promise.all(doc.data.sessionIds.map((sessionId) => readDoc('session', sessionId)));
        const otherAgendas = (await listDocs('agenda')).filter((agenda) => agenda.data.id !== id);
        if (doc.data.sessionIds.some((sessionId) => otherAgendas.some((agenda) => agenda.data.sessionIds.includes(sessionId)))) throw new CloudError(409, 'Een onderwerp is aan meerdere agenda’s gekoppeld. Er is niets verwijderd.');
        if (doc.data.runStatus === 'running' || sessions.some((session) => session?.data.runStatus === 'running')) throw new CloudError(409, 'Stop de VTO-agenda voordat je deze verwijdert.');
        q.data.agendas = Math.max(0, q.data.agendas - 1); q.data.sessions = Math.max(0, q.data.sessions - sessions.filter(Boolean).length); releaseQuota(q, 'agenda', id);
        await batch([quotaOperation(q), ...sessions.filter(Boolean).map(removal), removal(doc)]);
      });
    },
    async start(kind, id, question = '') {
      return retry(async () => {
        const [owner, q] = await Promise.all([readDoc(kind, id), quota()]); if (!owner) throw missing();
        if (kind === 'agenda') {
          if (owner.data.runStatus !== 'idle') throw new CloudError(409, 'Deze agenda is al gestart. Open de lopende agenda of maak een nieuwe.');
          if (q.data.activeAgendaId || q.data.activeSessions.length >= 2) throw new CloudError(409, 'Er loopt al een VTO-agenda of de beschikbare capaciteit is bezet.');
          q.data.activeAgendaId = id;
        } else {
          if (owner.data.runStatus === 'running' || (await linked(id)).some((agenda) => ['idle', 'running'].includes(agenda.data.runStatus))) throw new CloudError(409, 'Start dit onderwerp via de bijbehorende agenda of wacht tot het lopende overleg is afgerond.');
          if (owner.data.turns.length + 6 > 24 || q.data.activeSessions.length + Number(Boolean(q.data.activeAgendaId)) >= 2) throw new CloudError(409, 'Het maximum aantal bijdragen of gelijktijdige overleggen is bereikt.');
          owner.data.status = 'draft'; owner.data.synthesis = null;
          owner.execution = { step: 0, roundStart: owner.data.turns.length, question, evidence: null };
          owner.data.discussionQuestions ||= [];
          if (question) owner.data.discussionQuestions.push({ text: question, createdAt: stamp() });
          q.data.activeSessions.push(id);
        }
        const startWindow = Math.floor(now() / 60000);
        if (q.data.startWindow !== startWindow) { q.data.startWindow = startWindow; q.data.starts = 0; }
        if (q.data.starts >= 10) throw new CloudError(429, 'Er zijn te veel overleggen gestart. Probeer het over een minuut opnieuw.');
        q.data.starts += 1;
        owner.data.runStatus = 'running'; owner.data.error = null; owner.data.updatedAt = stamp(); owner.lease = null;
        await batch([quotaOperation(q), replacement(owner)]); return copy(owner.data);
      });
    },
    async cancel(kind, id) {
      return retry(async () => {
        const [owner, q] = await Promise.all([readDoc(kind, id), quota()]); if (!owner) throw missing();
        if (!['idle', 'running'].includes(owner.data.runStatus)) return copy(owner.data);
        if (kind === 'session' && (await linked(id)).some((agenda) => ['idle', 'running'].includes(agenda.data.runStatus))) throw new CloudError(409, 'Stop dit onderwerp via de VTO-agenda.');
        const children = kind === 'agenda' ? (await Promise.all(owner.data.sessionIds.map((sessionId) => readDoc('session', sessionId)))).filter(Boolean) : [];
        for (const doc of [owner, ...children]) {
          if (['idle', 'running'].includes(doc.data.runStatus)) { doc.data.runStatus = 'cancelled'; doc.data.error = null; doc.data.updatedAt = stamp(); if (doc.kind === 'session') doc.data.status = 'draft'; }
          doc.lease = null;
        }
        releaseQuota(q, kind, id);
        await batch([quotaOperation(q), replacement(owner), ...children.map(replacement)]); return copy(owner.data);
      });
    },
    /** Lease token and owner ETag fence every durable step against cancel, expiry and deletion. */
    async acquireStep(kind, id, { leaseMs = 110000, signal } = {}) {
      return retry(async () => {
        const owner = await readDoc(kind, id, signal); if (!owner) throw missing();
        if (owner.data.runStatus !== 'running') throw new CloudError(409, 'Dit overleg is niet actief.');
        if (owner.lease?.expiresAt > now()) return null;
        const session = kind === 'session' ? owner : await readDoc('session', owner.data.sessionIds[owner.data.currentIndex], signal);
        if (!session) throw missing();
        if (!session.execution && session.data.runStatus === 'idle') {
          session.execution = { step: 0, roundStart: session.data.turns.length, question: owner.data.focus || '', evidence: null };
          session.data.runStatus = 'running'; session.data.status = 'draft'; session.data.error = null;
          if (session.execution.question) (session.data.discussionQuestions ||= []).push({ text: session.execution.question, createdAt: stamp() });
        }
        if (!session.execution || session.data.runStatus !== 'running') throw new CloudError(409, 'De opgeslagen voortgang kan niet veilig worden voortgezet.');
        const lease = { token: randomUUID(), fence: (owner.leaseCounter || 0) + 1, expiresAt: now() + leaseMs,
          sessionId: session.data.id, step: session.execution.step };
        owner.leaseCounter = lease.fence; owner.lease = lease;
        session.data.updatedAt = stamp(); owner.data.updatedAt = stamp();
        await batch([replacement(owner), ...(kind === 'agenda' ? [replacement(session)] : [])], signal);
        return { ...lease, kind, id, session: copy(session.data), agenda: kind === 'agenda' ? copy(owner.data) : null, execution: copy(session.execution) };
      });
    },
    async commitStep(lease, result, { evidence, error, signal } = {}) {
      return retry(async () => {
        const owner = await readDoc(lease.kind, lease.id, signal);
        if (!owner || owner.data.runStatus !== 'running' || owner.lease?.token !== lease.token || owner.lease.fence !== lease.fence || owner.lease.expiresAt <= now()) return false;
        const session = lease.kind === 'session' ? owner : await readDoc('session', lease.sessionId, signal);
        if (!session || session.data.runStatus !== 'running' || session.execution?.step !== lease.step) return false;
        const q = await quota(signal);
        if (error) {
          session.data.runStatus = 'failed'; session.data.status = 'draft'; session.data.error = error;
          owner.data.runStatus = 'failed'; owner.data.error = error; releaseQuota(q, lease.kind, lease.id);
        } else if (result.turn && lease.step < 6) {
          session.data.turns.push(copy(result.turn)); session.execution.step += 1;
        } else if (result.synthesis && lease.step === 6) {
          session.data.synthesis = copy(result.synthesis); session.data.runStatus = 'completed'; session.data.error = null;
          const existing = new Set(session.data.actions.map((action) => action.text.toLocaleLowerCase('nl')));
          for (const action of result.actions || []) {
            if (session.data.actions.length >= 40) break;
            if (!existing.has(action.text.toLocaleLowerCase('nl'))) { session.data.actions.push(copy(action)); existing.add(action.text.toLocaleLowerCase('nl')); }
          }
          session.execution.step = 7;
          if (lease.kind === 'agenda') {
            owner.data.currentIndex += 1;
            if (owner.data.currentIndex === owner.data.sessionIds.length) { owner.data.runStatus = 'completed'; releaseQuota(q, 'agenda', lease.id); }
          } else releaseQuota(q, 'session', lease.id);
        } else throw new CloudError(502, 'De AI-stap heeft geen geldige uitvoer.');
        if (evidence) session.execution.evidence = copy(evidence);
        owner.lease = null; owner.data.updatedAt = stamp(); session.data.updatedAt = stamp();
        await batch([quotaOperation(q), replacement(owner), ...(lease.kind === 'agenda' ? [replacement(session)] : [])], signal);
        return true;
      });
    },
    async releaseStep(lease, { signal } = {}) {
      return retry(async () => {
        const owner = await readDoc(lease.kind, lease.id, signal);
        if (!owner || owner.lease?.token !== lease.token) return false;
        owner.lease = null; await batch([replacement(owner)], signal); return true;
      });
    },
    /** Explicit migration only: create missing UUIDs, skip exact matches, never overwrite. */
    async importEntities({ sessions = [], agendas = [] } = {}) {
      if (sessions.length + agendas.length > 99) throw new CloudError(400, 'Importeer maximaal 99 records per transactie.');
      const docs = [...sessions.map((entity) => wrap('session', copy(entity))), ...agendas.map((entity) => wrap('agenda', copy(entity)))];
      const ids = new Set();
      for (const doc of docs) {
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(doc.data.id) || ids.has(doc.id)) throw new CloudError(400, 'De import bevat ongeldige of dubbele identifiers.');
        ids.add(doc.id);
        if (doc.data.runStatus === 'running') {
          doc.data.runStatus = 'failed'; doc.data.error = 'Dit overleg was tijdens de migratie nog actief. Opgeslagen bijdragen zijn behouden.';
          if (doc.kind === 'session') doc.data.status = 'draft';
        }
      }
      return retry(async () => {
        const q = await quota(), fresh = [];
        for (const doc of docs) {
          const existing = await readDoc(doc.kind, doc.data.id);
          if (existing && JSON.stringify(existing.data) !== JSON.stringify(doc.data)) throw new CloudError(409, 'Een bestaand cloudrecord verschilt van de import. Er is niets overschreven.');
          if (!existing) fresh.push(doc);
        }
        const allAgendas = [...await listDocs('agenda'), ...docs.filter((item) => item.kind === 'agenda')];
        for (const doc of docs.filter((item) => item.kind === 'agenda')) {
          if (doc.data.sessionIds.some((id) => allAgendas.some((other) => other.data.id !== doc.data.id && other.data.sessionIds.includes(id)))) throw new CloudError(409, 'De import koppelt één onderwerp aan meerdere agenda’s. Er is niets geïmporteerd.');
          for (const id of doc.data.sessionIds) if (!ids.has('session:' + id) && !(await readDoc('session', id))) throw new CloudError(400, 'Een geïmporteerde agenda verwijst naar een ontbrekend onderwerp.');
        }
        if (!fresh.length) return { imported: 0, skipped: docs.length };
        q.data.sessions += fresh.filter((doc) => doc.kind === 'session').length;
        q.data.agendas += fresh.filter((doc) => doc.kind === 'agenda').length;
        if (q.data.sessions > 100 || q.data.agendas > 100) throw new CloudError(409, 'De import overschrijdt de opslaglimiet.');
        await batch([quotaOperation(q), ...fresh.map(creation)]);
        return { imported: fresh.length, skipped: docs.length - fresh.length };
      });
    },
    async consumeLoginAttempt(key) {
      const window = 900000, bucket = Math.floor(now() / window);
      const id = createHash('sha256').update(String(key)).digest('hex') + '-' + bucket;
      return retry(async () => {
        const doc = await readDoc('login', id) || wrap('login', { id, attempts: 0 }, { ttl: 900 });
        doc.data.attempts += 1;
        await batch([doc._etag ? replacement(doc) : creation(doc)]);
        return { allowed: doc.data.attempts <= 10, retryAfter: Math.max(1, Math.ceil(((bucket + 1) * window - now()) / 1000)) };
      });
    },
    close: async () => { if (!client) sdk.dispose?.(); },
  };
  return store;
}
