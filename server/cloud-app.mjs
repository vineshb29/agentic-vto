import express from 'express';
import { z } from 'zod';
import { createCloudStore, CloudError } from './cloud-store.mjs';
import { createCloudRunner } from './cloud-runner.mjs';
import { createAuth } from './auth.mjs';
import { createIntegrations } from './integrations.mjs';
import { createVoiceService } from './voice-service.mjs';
import { boundedCall, validDueDate } from './debate.mjs';
import { AppError, exportMarkdown } from './store.mjs';

const uuid = z.string().uuid();
const opaqueId = z.string().trim().min(1).max(768).refine((value) => !/[\u0000-\u001f\u007f]/.test(value));
const empty = z.object({}).strict();
const date = z.string().length(10).refine(validDueDate);
const topicQuery = z.object({ search: z.string().max(200).optional(), category: z.string().max(128).optional(), cursor: z.string().max(8192).optional(), from: date.optional(), to: date.optional() }).strict()
  .refine((value) => (!value.from && !value.to) || (value.from && value.to && value.from <= value.to));
const newSession = z.object({ topicId: opaqueId, title: z.string().trim().min(1).max(200).optional() }).strict();
const newAgenda = z.object({ topicIds: z.array(opaqueId).min(1).max(6).refine((ids) => new Set(ids).size === ids.length),
  title: z.string().trim().min(1).max(200).optional(), focus: z.string().trim().max(2000).optional() }).strict();
const sessionPatch = z.object({ notes: z.string().max(16000).optional(), status: z.enum(['draft', 'reviewed']).optional() }).strict().refine((value) => Object.keys(value).length);
const actionPatch = z.object({ text: z.string().trim().min(1).max(1000).optional(), owner: z.string().trim().max(120).optional(),
  dueDate: z.string().max(10).refine(validDueDate).optional(), status: z.enum(['open', 'done']).optional() }).strict().refine((value) => Object.keys(value).length);
const voiceBody = z.object({ sessionId: uuid, turnId: uuid, priority: z.enum(['playback', 'prefetch']).optional() }).strict();
const listQuery = z.object({ summary: z.literal('1').optional() }).strict();
function parse(schema, value) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new CloudError(400, 'Controleer de ingevulde gegevens.');
  return parsed.data;
}

export function createCloudApp({ config = {}, store, integrations, auth, voiceService, runnerOptions = {} } = {}) {
  store ||= createCloudStore({ config });
  integrations ||= createIntegrations({ config });
  auth ||= createAuth({ config, consumeAttempt: (key) => store.consumeLoginAttempt(key) });
  const runner = createCloudRunner({ store, integrations, ...runnerOptions });
  if (config.VERCEL !== '1') voiceService ||= createVoiceService({ synthesize: (input) => integrations.synthesizeSpeech(input),
    fingerprint: JSON.stringify([config.VTO_LOCAL_VOICE, config.AZURE_OPENAI_ENDPOINT, config.AZURE_OPENAI_TTS_DEPLOYMENT]) });
  const app = express();
  app.disable('x-powered-by'); app.set('trust proxy', false); app.set('query parser', 'simple');
  app.use('/api', auth.guard);
  app.use('/api', express.json({ limit: '64kb', strict: true, inflate: false }));
  app.use('/api/auth', auth.router);
  app.use('/api', auth.requireAuth);
  let reads = 0;
  const controllers = new Set();
  async function external(operation) {
    if (reads >= 8) throw new CloudError(429, 'De gegevensbron is bezig. Probeer het zo opnieuw.');
    reads += 1;
    try { return await boundedCall(operation, { timeoutMs: 25000 }); }
    catch (error) {
      if (error instanceof CloudError || error instanceof AppError) throw error;
      if (integrations.isSafeProviderError?.(error) && [400, 503].includes(error.status)) throw new CloudError(error.status, error.message);
      throw new CloudError(503, 'De gegevensbron is tijdelijk niet beschikbaar.');
    } finally { reads -= 1; }
  }
  async function withRequest(res, work) {
    const controller = new AbortController(); controllers.add(controller);
    const disconnect = () => { if (!res.writableEnded) controller.abort(new DOMException('Verbinding onderbroken', 'AbortError')); };
    res.once('close', disconnect);
    try { return await work(controller.signal); }
    finally { res.off('close', disconnect); controllers.delete(controller); }
  }

  app.get('/api/health', async (_req, res) => {
    const health = await external(() => integrations.getHealth());
    res.json({ ...health, execution: 'request-driven', ...(config.VERCEL === '1' ? { voice: {
      provider: 'cloud', configured: true, message: 'Nederlandse cloudstem; beschikbaarheid wordt bij afspelen gecontroleerd.',
    } } : {}) });
  });
  app.get('/api/topics', async (req, res) => res.json(await external(() => integrations.listTopics(parse(topicQuery, req.query)))));
  app.get('/api/topics/:id', async (req, res) => {
    const id = parse(opaqueId, req.params.id), topic = await external(() => integrations.getTopic(id));
    if (!topic) throw new CloudError(404, 'Dit onderwerp is niet gevonden.'); res.json(topic);
  });
  app.get('/api/sessions', async (req, res) => res.json({ sessions: await store.listSessions({ summary: Boolean(parse(listQuery, req.query).summary) }) }));
  app.post('/api/sessions', async (req, res) => {
    const { topicId, title } = parse(newSession, req.body);
    const topic = await external(() => integrations.getTopic(topicId));
    if (!topic) throw new CloudError(404, 'Dit onderwerp is niet gevonden.');
    res.status(201).json(await store.createSession(topic, title));
  });
  app.get('/api/sessions/:id', async (req, res) => res.json(await runner.getSession(parse(uuid, req.params.id))));
  app.post('/api/sessions/:id/debate', async (req, res) => {
    const { question } = parse(z.object({ question: z.string().trim().max(2000).optional() }).strict(), req.body || {});
    await runner.startSession(parse(uuid, req.params.id), question); res.status(202).json({ started: true });
  });
  app.post('/api/sessions/:id/advance', async (req, res) => {
    parse(empty, req.body || {}); const id = parse(uuid, req.params.id);
    const result = await withRequest(res, (signal) => runner.advanceSession(id, { signal }));
    if (!res.destroyed) res.status(result.busy ? 202 : 200).json(result.entity);
  });
  app.post('/api/sessions/:id/cancel', async (req, res) => { parse(empty, req.body || {}); res.json(await runner.cancelSession(parse(uuid, req.params.id))); });
  app.patch('/api/sessions/:id', async (req, res) => {
    const patch = parse(sessionPatch, req.body), id = parse(uuid, req.params.id);
    res.json(await store.mutateSession(id, (session) => {
      if (patch.status === 'reviewed' && (session.runStatus !== 'completed' || !session.synthesis)) throw new CloudError(409, 'Alleen een afgerond overleg met synthese kan worden beoordeeld.');
      if (patch.notes !== undefined) { session.notes = patch.notes; session.status = 'draft'; }
      if (patch.status !== undefined) session.status = patch.status;
    }));
  });
  app.patch('/api/sessions/:id/actions/:actionId', async (req, res) => {
    const patch = parse(actionPatch, req.body), id = parse(uuid, req.params.id), actionId = parse(uuid, req.params.actionId);
    res.json(await store.mutateSession(id, (session) => {
      const action = session.actions.find((item) => item.id === actionId);
      if (!action) throw new CloudError(404, 'Deze actie is niet gevonden.');
      Object.assign(action, patch); session.status = 'draft';
    }));
  });
  app.get('/api/sessions/:id/export', async (req, res) => {
    const session = await runner.getSession(parse(uuid, req.params.id));
    res.set('Content-Disposition', 'attachment; filename="vto-' + session.id + '.md"');
    res.type('text/markdown; charset=utf-8').send(exportMarkdown(session));
  });
  app.delete('/api/sessions/:id', async (req, res) => { await store.deleteSession(parse(uuid, req.params.id)); res.status(204).end(); });
  app.get('/api/agendas', async (req, res) => {
    const summary = Boolean(parse(listQuery, req.query).summary), agendas = await store.listAgendas({ summary });
    res.json({ agendas: summary ? agendas : await Promise.all(agendas.map((agenda) => runner.getAgenda(agenda.id))) });
  });
  app.post('/api/agendas', async (req, res) => {
    const { topicIds, title, focus } = parse(newAgenda, req.body);
    const topics = await external(async (signal) => {
      const result = [];
      for (const id of topicIds) {
        signal.throwIfAborted(); const topic = await integrations.getTopic(id);
        if (!topic) throw new CloudError(404, 'Een geselecteerd onderwerp is niet gevonden. De agenda is niet aangemaakt.'); result.push(topic);
      }
      return result;
    });
    const agenda = await store.createAgenda(topics, title, focus); res.status(201).json(await runner.getAgenda(agenda.id));
  });
  app.get('/api/agendas/:id', async (req, res) => res.json(await runner.getAgenda(parse(uuid, req.params.id))));
  app.post('/api/agendas/:id/start', async (req, res) => { parse(empty, req.body || {}); await runner.startAgenda(parse(uuid, req.params.id)); res.status(202).json({ started: true }); });
  app.post('/api/agendas/:id/advance', async (req, res) => {
    parse(empty, req.body || {}); const id = parse(uuid, req.params.id);
    const result = await withRequest(res, (signal) => runner.advanceAgenda(id, { signal }));
    if (!res.destroyed) res.status(result.busy ? 202 : 200).json(result.entity);
  });
  app.post('/api/agendas/:id/cancel', async (req, res) => { parse(empty, req.body || {}); res.json(await runner.cancelAgenda(parse(uuid, req.params.id))); });
  app.delete('/api/agendas/:id', async (req, res) => { await store.deleteAgenda(parse(uuid, req.params.id)); res.status(204).end(); });
  app.post('/api/voice', async (req, res) => {
    const body = parse(voiceBody, req.body);
    const session = await runner.getSession(body.sessionId), turn = session.turns.find((item) => item.id === body.turnId);
    if (!turn) throw new CloudError(404, 'Deze bijdrage is niet gevonden.');
    if (!voiceService || config.VERCEL === '1') throw new CloudError(503, 'De cloudvoorleesfunctie is op dit adres niet beschikbaar.');
    const result = await withRequest(res, (signal) => voiceService.prepare({ text: turn.text, agent: turn.agent, priority: body.priority, signal }));
    if (!res.destroyed) {
      res.set('X-VTO-Cache', result.cache); res.set('Server-Timing', 'speech;dur=' + result.milliseconds);
      if (result.timings) res.set('X-VTO-Timing', JSON.stringify(result.timings));
      if (result.captionMode === 'segments') res.set('X-VTO-Captions', 'segments');
      res.type(result.type).send(result.audio);
    }
  });
  app.use('/api', (_req, res) => res.status(404).json({ error: 'Dit API-adres is niet gevonden.' }));
  app.use((error, _req, res, _next) => {
    if (res.destroyed) return;
    if (res.headersSent) return res.end();
    if (error instanceof CloudError || error instanceof AppError) return res.status(error.status).json({ error: error.message });
    if (error?.type === 'entity.too.large') return res.status(413).json({ error: 'Het verzoek is te groot.' });
    if (error?.type === 'entity.parse.failed' || error instanceof URIError) return res.status(400).json({ error: 'Het verzoek bevat ongeldige gegevens.' });
    if (['encoding.unsupported', 'charset.unsupported'].includes(error?.type)) return res.status(415).json({ error: 'Deze verzoekcodering wordt niet ondersteund.' });
    res.status(500).json({ error: 'Er is iets misgegaan. Probeer het opnieuw.' });
  });
  Object.assign(app.locals, { store, runner, voiceService, close: async () => {
    for (const controller of controllers) controller.abort();
    await runner.close(); await voiceService?.close(); await store.close?.();
  } });
  return app;
}
