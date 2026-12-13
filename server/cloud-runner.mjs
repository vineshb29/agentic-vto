import { CloudError } from './cloud-store.mjs';
import { AppError } from './store.mjs';
import { boundedCall, buildDebateEvidence, generateDebateStep } from './debate.mjs';

/** Each awaited advance performs at most one LLM call and commits behind a persisted lease. */
export function createCloudRunner({ store, integrations, stepGenerator = generateDebateStep, requestTimeoutMs = 105000, leaseMs = 115000 } = {}) {
  const active = new Map();
  let closed = false;
  async function getSession(id, options) {
    const session = await store.getSession(id, options);
    if (!session) throw new CloudError(404, 'Dit overleg is niet gevonden.');
    return session;
  }
  async function getAgenda(id, options) {
    const agenda = await store.getAgenda(id, options);
    if (!agenda) throw new CloudError(404, 'Deze VTO-agenda is niet gevonden.');
    return { ...agenda, sessions: await Promise.all(agenda.sessionIds.map((sessionId) => getSession(sessionId, options))) };
  }
  const entity = (kind, id, signal) => kind === 'agenda' ? getAgenda(id, { signal }) : getSession(id, { signal });

  function advance(kind, id, { signal: callerSignal } = {}) {
    if (closed) return Promise.reject(new CloudError(503, 'De toepassing wordt afgesloten.'));
    const controller = new AbortController();
    const abort = () => controller.abort(callerSignal.reason || new DOMException('Onderbroken', 'AbortError'));
    if (callerSignal?.aborted) abort(); else callerSignal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => controller.abort(new CloudError(504, 'Deze gespreksstap duurde te lang. Je kunt de opgeslagen voortgang opnieuw openen.')), requestTimeoutMs);
    const pending = boundedCall(() => execute(kind, id, controller.signal), { signal: controller.signal, timeoutMs: requestTimeoutMs + 1000 }).finally(() => {
      clearTimeout(timer); callerSignal?.removeEventListener('abort', abort); active.delete(controller);
    });
    active.set(controller, pending);
    return pending;
  }

  async function execute(kind, id, signal) {
    let lease;
    try {
      lease = await store.acquireStep(kind, id, { signal, leaseMs });
      if (!lease) return { busy: true, entity: await entity(kind, id, signal) };
      const sessions = lease.agenda ? await Promise.all(lease.agenda.sessionIds.map((sessionId) =>
        sessionId === lease.session.id ? lease.session : getSession(sessionId, { signal }))) : [lease.session];
      const agendaContext = {
        relatedTopics: sessions.map((session) => session.topic),
        priorInsights: sessions.slice(0, lease.agenda?.currentIndex || 0).map((session) => ({ topicId: session.topic.id,
          summary: session.synthesis?.summary, hypotheses: session.synthesis?.hypotheses })),
      };
      let evidence = lease.execution.evidence;
      if (!evidence) {
        let supplied = [];
        try { supplied = await boundedCall(() => integrations.getEvidence(lease.session.topic), { signal, timeoutMs: 8000 }); }
        catch (error) { if (signal.aborted) throw error; }
        evidence = buildDebateEvidence(lease.session.topic, supplied, agendaContext.relatedTopics);
      }
      const result = await stepGenerator({ session: lease.session, step: lease.execution.step, question: lease.execution.question,
        evidence, agendaContext, integrations, signal, timeoutMs: 80000 });
      signal.throwIfAborted();
      const committed = await store.commitStep(lease, result, { evidence, signal });
      return { busy: !committed, entity: await entity(kind, id, signal) };
    } catch (error) {
      if (lease && !signal.aborted && !(error instanceof CloudError)) {
        const message = error instanceof AppError || integrations.isSafeProviderError?.(error) ? error.message : 'De AI-dienst gaf geen bruikbaar antwoord. Opgeslagen bijdragen zijn behouden.';
        await store.commitStep(lease, null, { error: message, signal });
        return { busy: false, entity: await entity(kind, id, signal) };
      }
      if (lease) {
        try { await store.releaseStep(lease, { signal: AbortSignal.timeout(3000) }); } catch { /* An abandoned lease expires and can be reclaimed. */ }
      }
      if (signal.aborted) throw signal.reason;
      throw error;
    }
  }

  return {
    getSession, getAgenda,
    startAgenda: (id) => store.start('agenda', id),
    startSession: (id, question) => store.start('session', id, question),
    cancelAgenda: async (id) => { await store.cancel('agenda', id); return getAgenda(id); },
    cancelSession: (id) => store.cancel('session', id),
    advanceAgenda: (id, options) => advance('agenda', id, options),
    advanceSession: (id, options) => advance('session', id, options),
    async close() {
      closed = true;
      const pending = [...active.values()];
      for (const controller of active.keys()) controller.abort(new DOMException('Afgesloten', 'AbortError'));
      await Promise.allSettled(pending);
    },
  };
}
