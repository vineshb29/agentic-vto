import { AppError } from './store.mjs';

export function createAgendaRunner({ store, debates }) {
  let active = null;
  let closed = false;
  const storageFailures = new Map();
  const storageMessage = 'De VTO-agenda kon niet worden opgeslagen. Controleer vrije schijfruimte en herstart de toepassing.';

  function requireAgenda(id) {
    const agenda = store.getAgenda(id);
    if (!agenda) throw new AppError(404, 'Deze VTO-agenda is niet gevonden.');
    return agenda;
  }

  function getAgenda(id) {
    const agenda = requireAgenda(id);
    const error = storageFailures.get(id);
    return { ...agenda, ...(error ? { runStatus: 'failed', error } : {}),
      sessions: agenda.sessionIds.map((sessionId) => debates.getSession(sessionId)) };
  }

  async function run(entry, agenda) {
    try {
      for (let index = 0; index < agenda.sessionIds.length; index += 1) {
        if (entry.stopped) return;
        store.mutateAgenda(agenda.id, (current) => { current.currentIndex = index; });
        const sessionId = agenda.sessionIds[index];
        entry.currentSessionId = sessionId;
        debates.start(sessionId, agenda.focus, {
          relatedTopics: agenda.sessionIds.map((id) => debates.getSession(id).topic),
          priorInsights: agenda.sessionIds.slice(0, index).map((id) => {
            const previous = debates.getSession(id);
            return { topicId: previous.topic.id, summary: previous.synthesis?.summary, hypotheses: previous.synthesis?.hypotheses };
          }),
        });
        await debates.waitForIdle(sessionId);
        entry.currentSessionId = null;
        if (entry.stopped) return;
        const session = debates.getSession(sessionId);
        if (session.runStatus !== 'completed' || !session.synthesis) {
          throw new AppError(502, session.error || 'Een onderwerp is niet afgerond. De resterende onderwerpen zijn niet gestart.');
        }
        store.mutateAgenda(agenda.id, (current) => {
          current.currentIndex = index + 1;
          if (index + 1 === agenda.sessionIds.length) { current.runStatus = 'completed'; current.error = null; }
        });
      }
    } catch (error) {
      if (entry.stopped) return;
      store.mutateAgenda(agenda.id, (current) => {
        current.runStatus = 'failed';
        current.error = error instanceof AppError ? error.message : 'De VTO-agenda kon niet worden voortgezet. Opgeslagen bijdragen zijn behouden.';
      });
    }
  }

  function start(id) {
    if (closed) throw new AppError(503, 'De toepassing wordt afgesloten.');
    if (storageFailures.size) throw new AppError(507, storageMessage);
    const agenda = requireAgenda(id);
    if (agenda.runStatus !== 'idle') throw new AppError(409, 'Deze agenda is al gestart. Maak een nieuwe agenda om onderwerpen opnieuw te bespreken.');
    if (active) throw new AppError(409, 'Er loopt al een VTO-agenda. Stop die of wacht tot deze klaar is.');
    if (debates.availableSlots < 1) throw new AppError(429, 'Er lopen al overleggen. Wacht tot er ruimte is voor deze agenda.');
    if (agenda.sessionIds.some((sessionId) => debates.getSession(sessionId).runStatus !== 'idle')) {
      throw new AppError(409, 'Een onderwerp uit deze agenda is al gestart. Maak een nieuwe agenda.');
    }
    store.mutateAgenda(id, (current) => { current.runStatus = 'running'; current.error = null; current.currentIndex = 0; });
    const entry = { id, currentSessionId: null, stopped: false, promise: null };
    active = entry;
    entry.promise = run(entry, agenda).catch(() => {
      storageFailures.set(id, storageMessage);
    }).finally(() => {
      if (active === entry) active = null;
    });
    return { started: true };
  }

  function cancel(id) {
    const agenda = getAgenda(id);
    if (!['idle', 'running'].includes(agenda.runStatus)) return agenda;
    const entry = active?.id === id ? active : null;
    if (entry) entry.stopped = true;
    try {
      store.mutateAgenda(id, (current) => { current.runStatus = 'cancelled'; current.error = null; });
      for (const session of agenda.sessions) {
        if (session.runStatus === 'idle') store.mutateSession(session.id, (current) => {
          current.runStatus = 'cancelled'; current.status = 'draft'; current.error = null;
        });
      }
    } catch {
      storageFailures.set(id, storageMessage);
      throw new AppError(507, storageMessage);
    } finally {
      if (entry?.currentSessionId) debates.cancel(entry.currentSessionId);
    }
    return getAgenda(id);
  }

  return {
    start, cancel, getAgenda,
    listAgendas: () => store.listAgendas().map((agenda) => getAgenda(agenda.id)),
    assertSessionAvailable(sessionId) {
      if (store.listAgendas().some((agenda) => ['idle', 'running'].includes(agenda.runStatus) && agenda.sessionIds.includes(sessionId))) {
        throw new AppError(409, 'Start of stop dit onderwerp via de bijbehorende VTO-agenda.');
      }
    },
    waitForIdle: (id) => active?.id === id ? active.promise : Promise.resolve(),
    async close() {
      closed = true;
      const entry = active;
      if (!entry) return;
      try { cancel(entry.id); } catch { /* Cancellation still interrupts the owned debate if storage fails. */ }
      await entry.promise;
    },
  };
}
