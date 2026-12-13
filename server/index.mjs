import express from 'express';
import { z } from 'zod';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';
import { AppError, createStore, exportMarkdown } from './store.mjs';
import { boundedCall, createDebateRunner, validDueDate } from './debate.mjs';
import { createAgendaRunner } from './agendas.mjs';
import { createVoiceService } from './voice-service.mjs';
import { warmLocalVoice, closeLocalVoice, localVoiceFingerprint } from './local-voice.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const uuid = z.string().uuid();
const opaqueId = z.string().trim().min(1).max(768).refine((value) => !/[\u0000-\u001f\u007f]/.test(value));
const createSchema = z.object({ topicId: opaqueId, title: z.string().trim().min(1).max(200).optional() }).strict();
const debateSchema = z.object({ question: z.string().trim().max(2000).optional() }).strict();
const patchSchema = z.object({ notes: z.string().max(16000).optional(), status: z.enum(['draft', 'reviewed']).optional() }).strict().refine((value) => Object.keys(value).length > 0);
const actionSchema = z.object({
  text: z.string().trim().min(1).max(1000).optional(),
  status: z.enum(['open', 'done']).optional(), owner: z.string().trim().max(120).optional(),
  dueDate: z.string().max(10).refine(validDueDate).optional(),
}).strict().refine((value) => Object.keys(value).length > 0);
const date = z.string().length(10).refine(validDueDate);
const querySchema = z.object({ search: z.string().max(200).optional(), category: z.string().max(128).optional(), cursor: z.string().max(8192).optional(),
  from: date.optional(), to: date.optional(),
}).strict().refine((query) => (query.from === undefined && query.to === undefined) ||
  (query.from !== undefined && query.to !== undefined && query.from <= query.to));
const agendaSchema = z.object({
  topicIds: z.array(opaqueId).min(1).max(6).refine((ids) => new Set(ids).size === ids.length),
  title: z.string().trim().min(1).max(200).optional(), focus: z.string().trim().max(2000).optional(),
}).strict();
const emptySchema = z.object({}).strict();
const voiceSchema = z.object({ sessionId: uuid, turnId: uuid, priority: z.enum(['playback', 'prefetch']).optional() }).strict();

function parse(schema, value) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new AppError(400, 'Controleer de ingevulde gegevens.');
  return parsed.data;
}

function localAddress(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function safeError(error, _req, res, _next) {
  if (res.headersSent) return res.end();
  if (error instanceof AppError) return res.status(error.status).json({ error: error.message });
  if (error?.type === 'entity.too.large') return res.status(413).json({ error: 'Het verzoek is te groot.' });
  if (error?.type === 'encoding.unsupported' || error?.type === 'charset.unsupported') return res.status(415).json({ error: 'Deze verzoekcodering wordt niet ondersteund.' });
  if (error?.type === 'entity.parse.failed' || error instanceof URIError) return res.status(400).json({ error: 'Het verzoek bevat ongeldige gegevens.' });
  return res.status(500).json({ error: 'Er is iets misgegaan. Probeer het opnieuw.' });
}

function security(development) {
  return (req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer', 'Cross-Origin-Resource-Policy': 'same-origin',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'" + (development ? " 'unsafe-inline'" : '') +
        "; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'" +
        (development ? ' ws://127.0.0.1:* ws://localhost:*' : '') + "; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    });
    if (!localAddress(req.socket.remoteAddress)) return next(new AppError(403, 'Deze toepassing is uitsluitend lokaal beschikbaar.'));
    const host = req.headers.host;
    let target;
    try {
      if (!host || /[\s/@\\?#]/.test(host)) throw new Error();
      target = new URL('http://' + host);
      if (!['localhost', '127.0.0.1', '[::1]'].includes(target.hostname) || Number(target.port || 80) !== req.socket.localPort) throw new Error();
    } catch {
      return next(new AppError(403, 'Dit lokale adres is niet toegestaan.'));
    }
    const origin = req.headers.origin;
    if (origin && origin !== target.origin) return next(new AppError(403, 'Een verzoek vanaf een andere website is niet toegestaan.'));
    const site = req.headers['sec-fetch-site'];
    // A top-level link may open the public shell; API access remains same-origin.
    const shellNavigation = ['GET', 'HEAD'].includes(req.method) && ['/', '/index.html'].includes(req.path) &&
      req.headers['sec-fetch-mode'] === 'navigate' && req.headers['sec-fetch-dest'] === 'document';
    if (site && !['same-origin', 'none'].includes(site) && !shellNavigation) return next(new AppError(403, 'Een verzoek vanaf een andere website is niet toegestaan.'));
    if (req.path.startsWith('/api')) {
      res.set('Cache-Control', 'no-store');
      if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) &&
        (Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding']) && !req.is('application/json')) {
        return next(new AppError(415, 'Gebruik een JSON-verzoek.'));
      }
    }
    next();
  };
}

export function createApp({ store, integrations, development = false, debateOptions = {}, externalTimeoutMs = 30000, voiceOptions = {}, voiceFingerprint = 'injected-adapter' } = {}) {
  if (!store || !integrations) throw new TypeError('store and integrations are required');
  const app = express();
  const debates = createDebateRunner({ store, integrations, ...debateOptions });
  const agendas = createAgendaRunner({ store, debates });
  app.disable('x-powered-by');
  app.set('trust proxy', false);
  app.set('query parser', 'simple');
  app.use(security(development));
  app.use('/api', express.json({ limit: '64kb', strict: true, inflate: false }));
  let externalActive = 0;
  const windows = new Map();
  const requestControllers = new Set();
  const voiceService = createVoiceService({
    ...voiceOptions, fingerprint: voiceFingerprint, synthesize: (input) => integrations.synthesizeSpeech(input),
    onCreate: () => rateLimit('voice', 24),
  });

  function rateLimit(kind, limit) {
    const now = Date.now();
    let bucket = windows.get(kind);
    if (!bucket || now >= bucket.until) { bucket = { count: 0, until: now + 60000 }; windows.set(kind, bucket); }
    if (bucket.count >= limit) throw new AppError(429, 'Er zijn te veel verzoeken. Probeer het over een minuut opnieuw.');
    bucket.count += 1;
  }

  function sessionFor(id) {
    parse(uuid, id);
    return debates.getSession(id);
  }

  async function external(operation, message = 'De gegevensbron is tijdelijk niet beschikbaar.') {
    if (externalActive >= 8) throw new AppError(429, 'De gegevensbron is bezig. Probeer het zo opnieuw.');
    externalActive += 1;
    const controller = new AbortController();
    requestControllers.add(controller);
    try {
      return await boundedCall(operation, { signal: controller.signal, timeoutMs: externalTimeoutMs, message });
    } catch (error) {
      if (error instanceof AppError) throw error;
      if (integrations.isSafeProviderError?.(error) && [400, 503].includes(error.status)) throw new AppError(error.status, error.message);
      throw new AppError(503, message);
    } finally {
      externalActive -= 1;
      requestControllers.delete(controller);
    }
  }

  app.get('/api/health', async (_req, res) => res.json(await external(() => integrations.getHealth(), 'De verbindingsstatus is tijdelijk niet beschikbaar.')));
  app.get('/api/topics', async (req, res) => {
    const query = parse(querySchema, req.query);
    res.json(await external(() => integrations.listTopics(query)));
  });
  app.get('/api/topics/:id', async (req, res) => {
    const id = parse(opaqueId, req.params.id);
    const topic = await external(() => integrations.getTopic(id));
    if (!topic) throw new AppError(404, 'Dit onderwerp is niet gevonden.');
    res.json(topic);
  });
  app.get('/api/agendas', (req, res) => {
    if (req.query.summary === '1') return res.json({ agendas: store.listAgendas().map(({ id, title, focus, createdAt, updatedAt, runStatus, currentIndex, sessionIds, error }) =>
      ({ id, title, focus, createdAt, updatedAt, runStatus, currentIndex, sessionIds, error })) });
    res.json({ agendas: agendas.listAgendas() });
  });
  app.post('/api/agendas', async (req, res) => {
    const { topicIds, title, focus } = parse(agendaSchema, req.body);
    rateLimit('agenda-create', 10);
    const topics = await external(async (signal) => {
      const resolved = [];
      for (const topicId of topicIds) {
        if (signal.aborted) throw signal.reason;
        const topic = await integrations.getTopic(topicId);
        if (!topic) throw new AppError(404, 'Een geselecteerd onderwerp is niet gevonden. De agenda is niet aangemaakt.');
        resolved.push(topic);
      }
      return resolved;
    });
    const agenda = store.createAgenda(topics, { title, focus });
    res.status(201).json(agendas.getAgenda(agenda.id));
  });
  app.get('/api/agendas/:id', (req, res) => res.json(agendas.getAgenda(parse(uuid, req.params.id))));
  app.post('/api/agendas/:id/start', (req, res) => {
    parse(emptySchema, req.body || {});
    const id = parse(uuid, req.params.id);
    rateLimit('agenda-start', 5);
    res.status(202).json(agendas.start(id));
  });
  app.post('/api/agendas/:id/cancel', (req, res) => {
    parse(emptySchema, req.body || {});
    res.json(agendas.cancel(parse(uuid, req.params.id)));
  });
  app.get('/api/sessions', (req, res) => {
    if (req.query.summary === '1') return res.json({ sessions: store.listSessions().map(({ id, title, createdAt, updatedAt, runStatus, status }) =>
      ({ id, title, createdAt, updatedAt, runStatus, status })) });
    res.json({ sessions: store.listSessions().map((session) => debates.getSession(session.id)) });
  });
  app.post('/api/sessions', async (req, res) => {
    const { topicId, title } = parse(createSchema, req.body);
    rateLimit('create', 30);
    const topic = await external(() => integrations.getTopic(topicId));
    if (!topic) throw new AppError(404, 'Dit onderwerp is niet gevonden.');
    res.status(201).json(store.createSession(topic, title));
  });
  app.get('/api/sessions/:id', (req, res) => res.json(sessionFor(req.params.id)));
  app.post('/api/sessions/:id/debate', (req, res) => {
    const { question } = parse(debateSchema, req.body || {});
    const session = sessionFor(req.params.id);
    agendas.assertSessionAvailable(session.id);
    rateLimit('debate', 10);
    res.status(202).json(debates.start(session.id, question));
  });
  app.post('/api/sessions/:id/cancel', (req, res) => {
    parse(z.object({}).strict(), req.body || {});
    const session = sessionFor(req.params.id);
    agendas.assertSessionAvailable(session.id);
    res.json(debates.cancel(session.id));
  });
  app.patch('/api/sessions/:id', (req, res) => {
    const patch = parse(patchSchema, req.body);
    const session = sessionFor(req.params.id);
    if (patch.status === 'reviewed' && (session.runStatus !== 'completed' || !session.synthesis)) {
      throw new AppError(409, 'Alleen een afgerond overleg met synthese kan worden beoordeeld.');
    }
    res.json(store.mutateSession(session.id, (current) => {
      if (patch.notes !== undefined) { current.notes = patch.notes; current.status = 'draft'; }
      if (patch.status !== undefined) current.status = patch.status;
    }));
  });
  app.patch('/api/sessions/:id/actions/:actionId', (req, res) => {
    const patch = parse(actionSchema, req.body);
    const session = sessionFor(req.params.id);
    const actionId = parse(uuid, req.params.actionId);
    if (!session.actions.some((action) => action.id === actionId)) throw new AppError(404, 'Deze actie is niet gevonden.');
    res.json(store.mutateSession(session.id, (current) => {
      Object.assign(current.actions.find((action) => action.id === actionId), patch);
      current.status = 'draft';
    }));
  });
  app.get('/api/sessions/:id/export', (req, res) => {
    const session = sessionFor(req.params.id);
    res.set('Content-Disposition', 'attachment; filename="vto-' + session.id + '.md"');
    res.type('text/markdown; charset=utf-8').send(exportMarkdown(session));
  });
  app.post('/api/voice', async (req, res) => {
    const { sessionId, turnId, priority } = parse(voiceSchema, req.body);
    const turn = sessionFor(sessionId).turns.find((item) => item.id === turnId);
    if (!turn) throw new AppError(404, 'Deze bijdrage is niet gevonden.');
    const controller = new AbortController();
    requestControllers.add(controller);
    const disconnect = () => { if (!res.writableEnded) controller.abort(); };
    res.once('close', disconnect);
    try {
      const result = await voiceService.prepare({ text: turn.text, agent: turn.agent, signal: controller.signal, priority });
      if (!res.destroyed) {
        res.set('X-VTO-Cache', result.cache);
        res.set('Server-Timing', 'speech;dur=' + result.milliseconds);
        if (result.timings) res.set('X-VTO-Timing', JSON.stringify(result.timings));
        if (result.captionMode === 'segments') res.set('X-VTO-Captions', 'segments');
        res.type(result.type).send(result.audio);
      }
    } catch (error) {
      if (!res.destroyed) throw error instanceof AppError ? error : new AppError(503, 'De voorleesstem is niet beschikbaar. Gebruik desgewenst de browserstem.');
    } finally {
      res.off('close', disconnect);
      requestControllers.delete(controller);
    }
  });
  app.use('/api', (_req, res) => res.status(404).json({ error: 'Dit API-adres is niet gevonden.' }));
  app.use(safeError);
  app.locals.store = store;
  app.locals.debates = debates;
  app.locals.agendas = agendas;
  app.locals.voiceService = voiceService;
  app.locals.close = async () => {
    for (const controller of requestControllers) controller.abort();
    await agendas.close();
    await debates.close();
    await voiceService.close();
  };
  return app;
}

export async function startServer({ port, development = process.argv.includes('--dev') || process.env.NODE_ENV === 'development' } = {}) {
  let config = {};
  try { config = parseEnv(await readFile(resolve(ROOT, '.env'), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw new Error('Het lokale configuratiebestand kon niet worden gelezen.'); }
  const actualPort = Number(port ?? config.PORT ?? 4310);
  if (!Number.isInteger(actualPort) || actualPort < 0 || actualPort > 65535 || actualPort === 3000) throw new Error('Gebruik een geldig poortnummer; poort 3000 is gereserveerd. Standaard is 4310.');
  if (development) process.env.NODE_ENV = 'development';
  // Provider configuration is resolved exclusively by integrations, never sent to the browser.
  const integrations = await import('./integrations.mjs');
  const store = createStore({ filename: resolve(ROOT, 'data', 'vto.sqlite') });
  const app = createApp({ store, integrations, development, voiceFingerprint: () => JSON.stringify([
    localVoiceFingerprint(config), config.AZURE_OPENAI_ENDPOINT, config.AZURE_OPENAI_TTS_DEPLOYMENT,
  ]) });
  const server = createServer(app);
  server.requestTimeout = 60000;
  server.headersTimeout = 15000;
  server.keepAliveTimeout = 5000;
  let vite;
  try {
    if (development) {
      const { createServer: createViteServer } = await import('vite');
      vite = await createViteServer({ root: ROOT, appType: 'custom', envPrefix: 'VTO_PUBLIC_', server: {
        middlewareMode: true, hmr: { server }, fs: { deny: ['**/.env', '**/.env.*', '**/*.{pem,key,sqlite,sqlite-shm,sqlite-wal,db}', '**/data/**', '**/.local/**', '**/server/**', '**/tests/**'] },
      } });
      app.use(vite.middlewares);
      app.get(/.*/, async (req, res, next) => {
        if (!req.accepts('html')) return next();
        try { res.type('html').send(await vite.transformIndexHtml(req.originalUrl, await readFile(resolve(ROOT, 'index.html'), 'utf8'))); }
        catch { next(new AppError(503, 'De ontwikkelinterface is tijdelijk niet beschikbaar.')); }
      });
    } else {
      app.use(express.static(resolve(ROOT, 'dist'), { dotfiles: 'deny', index: false, redirect: false }));
      app.get(/.*/, async (req, res, next) => {
        if (!req.accepts('html') || req.path.split('/').some((part) => part.includes('.'))) return next();
        try { res.type('html').send(await readFile(resolve(ROOT, 'dist', 'index.html'), 'utf8')); }
        catch { next(new AppError(503, 'De interface is nog niet gebouwd. Voer npm run build uit.')); }
      });
    }
    app.use((_req, res) => res.status(404).json({ error: 'Deze pagina is niet gevonden.' }));
    app.use(safeError);
    await new Promise((resolveListen, reject) => {
      server.once('error', reject);
      server.listen(actualPort, '127.0.0.1', () => { server.off('error', reject); resolveListen(); });
    });
  } catch (error) {
    await app.locals.close();
    await vite?.close();
    store.close();
    throw error;
  }
  if (config.VTO_LOCAL_VOICE === 'true') void warmLocalVoice({ config }).catch(() => {});
  let closing;
  const close = () => closing ||= (async () => {
    const stopped = new Promise((done) => server.close(done));
    server.closeIdleConnections();
    await app.locals.close();
    await vite?.close();
    await stopped;
    await closeLocalVoice();
    store.close();
  })();
  return { app, server, close };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const running = await startServer();
    console.log('VTO Studio: http://127.0.0.1:' + running.server.address().port + ' (uitsluitend lokaal)');
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void running.close(); });
  } catch {
    console.error('VTO Studio kon niet starten. Controleer de lokale configuratie, beschikbare poort en opslagruimte.');
    process.exitCode = 1;
  }
}
