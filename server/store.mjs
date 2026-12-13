import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

export class AppError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'AppError';
    this.status = status;
  }
}

export function createStore({ filename = resolve('data', 'vto.sqlite'), maxSessions = 100 } = {}) {
  if (filename !== ':memory:') mkdirSync(dirname(resolve(filename)), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(filename);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  db.exec(
    'CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, updated_at TEXT NOT NULL, document TEXT NOT NULL CHECK(json_valid(document)));' +
    'CREATE INDEX IF NOT EXISTS sessions_updated ON sessions(updated_at DESC);' +
    'CREATE TABLE IF NOT EXISTS agendas (id TEXT PRIMARY KEY, updated_at TEXT NOT NULL, document TEXT NOT NULL CHECK(json_valid(document)));' +
    'CREATE INDEX IF NOT EXISTS agendas_updated ON agendas(updated_at DESC);',
  );
  const select = db.prepare('SELECT document FROM sessions WHERE id = ?');
  const save = db.prepare('UPDATE sessions SET updated_at = ?, document = ? WHERE id = ?');
  const insert = db.prepare('INSERT INTO sessions (id, updated_at, document) VALUES (?, ?, ?)');
  const all = db.prepare('SELECT document FROM sessions ORDER BY updated_at DESC LIMIT 100');
  const count = db.prepare('SELECT count(*) AS count FROM sessions');
  const selectAgenda = db.prepare('SELECT document FROM agendas WHERE id = ?');
  const saveAgenda = db.prepare('UPDATE agendas SET updated_at = ?, document = ? WHERE id = ?');
  const insertAgenda = db.prepare('INSERT INTO agendas (id, updated_at, document) VALUES (?, ?, ?)');
  const allAgendas = db.prepare('SELECT document FROM agendas ORDER BY updated_at DESC LIMIT 100');
  const agendaCount = db.prepare('SELECT count(*) AS count FROM agendas');

  function getSession(id) {
    const row = select.get(id);
    return row ? JSON.parse(row.document) : null;
  }

  function mutateSession(id, update) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const session = getSession(id);
      if (!session) throw new AppError(404, 'Dit overleg is niet gevonden.');
      update(session);
      session.updatedAt = new Date().toISOString();
      save.run(session.updatedAt, JSON.stringify(session), id);
      db.exec('COMMIT');
      return session;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  // A persisted running state cannot survive the process that owned its request.
  for (const row of db.prepare("SELECT id FROM sessions WHERE json_extract(document, '$.runStatus') = 'running'").all()) {
    mutateSession(row.id, (session) => {
      session.runStatus = 'failed';
      session.status = 'draft';
      session.error = 'Het overleg is onderbroken door een herstart. De opgeslagen bijdragen zijn behouden.';
    });
  }

  function createSession(topic, title) {
    if (count.get().count >= maxSessions) throw new AppError(409, 'De lokale opslag bevat het maximale aantal overleggen.');
    const now = new Date().toISOString();
    const session = {
      id: randomUUID(), title: title || topic.title, topic: structuredClone(topic),
      createdAt: now, updatedAt: now, status: 'draft', runStatus: 'idle', error: null,
      notes: '', turns: [], synthesis: null, actions: [], discussionQuestions: [],
    };
    insert.run(session.id, now, JSON.stringify(session));
    return session;
  }

  function getAgenda(id) {
    const row = selectAgenda.get(id);
    return row ? JSON.parse(row.document) : null;
  }

  function mutateAgenda(id, update) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const agenda = getAgenda(id);
      if (!agenda) throw new AppError(404, 'Deze VTO-agenda is niet gevonden.');
      update(agenda);
      agenda.updatedAt = new Date().toISOString();
      saveAgenda.run(agenda.updatedAt, JSON.stringify(agenda), id);
      db.exec('COMMIT');
      return agenda;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  for (const row of db.prepare("SELECT id FROM agendas WHERE json_extract(document, '$.runStatus') = 'running'").all()) {
    mutateAgenda(row.id, (agenda) => {
      agenda.runStatus = 'failed';
      agenda.error = 'De VTO-agenda is onderbroken door een herstart. Opgeslagen bijdragen zijn behouden; start desgewenst een nieuwe agenda.';
    });
  }

  return {
    getSession, mutateSession, createSession, getAgenda, mutateAgenda,
    listSessions: () => all.all().map((row) => JSON.parse(row.document)),
    listAgendas: () => allAgendas.all().map((row) => JSON.parse(row.document)),
    createAgenda(topics, { title = 'VTO-agenda', focus = '' } = {}) {
      if (!Array.isArray(topics) || topics.length < 1 || topics.length > 6 || new Set(topics.map((topic) => topic.id)).size !== topics.length) {
        throw new AppError(400, 'Kies één tot zes verschillende onderwerpen.');
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        if (agendaCount.get().count >= 100 || count.get().count + topics.length > maxSessions) {
          throw new AppError(409, 'Er is onvoldoende ruimte voor deze agenda in de lokale overlegopslag.');
        }
        const sessionIds = topics.map((topic) => createSession(topic).id);
        const now = new Date().toISOString();
        const agenda = { id: randomUUID(), title, focus, createdAt: now, updatedAt: now,
          runStatus: 'idle', currentIndex: 0, sessionIds, error: null };
        insertAgenda.run(agenda.id, now, JSON.stringify(agenda));
        db.exec('COMMIT');
        return agenda;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    close: () => db.close(),
  };
}

function plain(value) {
  return String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
}

function markdown(value) {
  return plain(value).replace(/[\\\x60*_{}\[\]()#+.!|<>~\-]/g, '\\$&');
}

export function safeSourceUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

export function exportMarkdown(session) {
  const lines = [
    '# ' + markdown(session.title), '',
    '**Status:** ' + (session.status === 'reviewed' ? 'Door gebruiker beoordeeld' : 'AI-CONCEPT — menselijke beoordeling vereist'),
    '**Overleg:** ' + markdown(session.runStatus),
    '**Bijgewerkt:** ' + markdown(session.updatedAt), '',
    '> AI-perspectieven, geen echte medewerkers. Dit document is geen gevalideerd fiscaal advies. Controleer bronnen, feiten en toepasselijkheid.', '',
    '## Onderwerp', markdown(session.topic.title), '', markdown(session.topic.summary), '',
  ];
  if (session.discussionQuestions?.length) {
    lines.push('## Bespreekvragen', '', ...session.discussionQuestions.map((question) => '- ' + markdown(question.text) + ' (' + markdown(question.createdAt) + ')'), '');
  }
  lines.push('## Bijdragen', '');
  for (const turn of session.turns) {
    lines.push('### ' + markdown(turn.name + ' — ' + turn.role) + ' (AI)', '', markdown(turn.text), '');
    if (turn.citations.length) lines.push('Bronnen: ' + turn.citations.map((source) => markdown(source.title)).join('; '), '');
    if (turn.note) {
      const kind = { insight: 'Inzicht', question: 'Vraag', hypothesis: 'Onbevestigde hypothese' }[turn.note.kind] || 'Notitie';
      lines.push('**' + kind + ':** ' + markdown(turn.note.text), '');
    }
    if (turn.diagram) {
      lines.push('**Diagram:** ' + markdown(turn.diagram.title));
      for (const node of turn.diagram.nodes) lines.push('- ' + markdown(node.id + ': ' + node.label));
      for (const edge of turn.diagram.edges) lines.push('- ' + markdown(edge.from + ' → ' + edge.to + (edge.label ? ': ' + edge.label : '')));
      lines.push('');
    }
    const cueKinds = { claim: 'Stelling', challenge: 'Tegenvraag', example: 'Voorbeeld', action: 'Vervolgactie', hypothesis: 'Onbevestigde hypothese' };
    for (const cue of (Array.isArray(turn.visualCues) ? turn.visualCues : []).slice(0, 5)) {
      if (!cue || !Number.isInteger(cue.start) || !Number.isInteger(cue.end) || cue.start < 0 || cue.end <= cue.start || cue.end > turn.text.length || !Object.hasOwn(cueKinds, cue.kind)) continue;
      lines.push('- Visueel accent — ' + cueKinds[cue.kind] + ': ' + markdown(String(cue.title || '').slice(0, 100)) +
        ' — passage: “' + markdown(turn.text.slice(cue.start, Math.min(cue.end, cue.start + 600))) + '”', '');
    }
  }
  if (session.synthesis) {
    lines.push('## Synthese', '', markdown(session.synthesis.summary), '');
    for (const [heading, key] of [['Overeenstemming', 'agreements'], ['Verschillen', 'disagreements'], ['Open vragen', 'openQuestions'], ['Onbevestigde hypothesen en toetsing', 'hypotheses']]) {
      if (session.synthesis[key]?.length) lines.push('### ' + heading, ...session.synthesis[key].map((item) => '- ' + markdown(item)), '');
    }
  }
  lines.push('## Acties', '');
  for (const action of session.actions) {
    lines.push('- [' + (action.status === 'done' ? 'x' : ' ') + '] ' + markdown(action.text) +
      ' — Eigenaar: ' + markdown(action.owner || 'Nog toe te wijzen') + '; datum: ' + markdown(action.dueDate || 'Niet vastgesteld'));
  }
  lines.push('', '## Notities', '', markdown(session.notes || 'Geen notities.'), '', '## Bronnen', '');
  const sources = new Map();
  sources.set('topic', { title: session.topic.sourceLabel || session.topic.title, url: session.topic.sourceUrl });
  for (const turn of session.turns) for (const source of turn.citations) sources.set(source.id, source);
  const seen = new Set();
  for (const source of sources.values()) {
    const url = safeSourceUrl(source.url);
    const key = url || source.title;
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push('- ' + markdown(source.title) + (url ? ' — <' + url.replace(/</g, '%3C').replace(/>/g, '%3E') + '>' : ' (geen openbare URL)'));
  }
  return lines.join('\n') + '\n';
}
