import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, errorText, isAbort } from './api';
import type { Agenda } from './types';

export function useAgendaAdvance(id: string, running: boolean, requestDriven: boolean, onAgenda: (agenda: Agenda) => void) {
  const [error, setError] = useState('');
  const active = useRef<AbortController | null>(null);
  const stopCurrent = useRef<() => void>(() => {});
  useEffect(() => {
    if (!running || !requestDriven) return;
    let disposed = false; let timer: number | undefined; let ownedRequest: AbortController | null = null;
    const schedule = (delay: number) => { if (!disposed) timer = window.setTimeout(() => void advance(), delay); };
    const advance = async () => {
      if (disposed) return;
      if (active.current) { schedule(300); return; }
      const controller = new AbortController(); active.current = controller; ownedRequest = controller;
      let timedOut = false;
      const deadline = window.setTimeout(() => { timedOut = true; controller.abort(); }, 125000);
      let nextDelay: number | null = null;
      try {
        const next = await api<Agenda>('/agendas/' + encodeURIComponent(id) + '/advance', { method: 'POST', body: '{}', signal: controller.signal });
        if (disposed || controller.signal.aborted) return;
        onAgenda(next); setError('');
        if (next.runStatus === 'running') nextDelay = 900;
      } catch (failure) {
        if (disposed || (isAbort(failure) && !timedOut)) return;
        if (failure instanceof ApiError && failure.status === 401) return;
        setError(timedOut ? 'De voorbereiding duurt langer dan verwacht. We proberen de opgeslagen voortgang opnieuw op te pakken.' : 'De voorbereiding wordt opnieuw geprobeerd. ' + errorText(failure));
        nextDelay = 5000;
      } finally {
        window.clearTimeout(deadline);
        if (active.current === controller) active.current = null;
        if (ownedRequest === controller) ownedRequest = null;
        if (nextDelay !== null) schedule(nextDelay);
      }
    };
    const stop = () => { disposed = true; window.clearTimeout(timer); ownedRequest?.abort(); };
    stopCurrent.current = stop;
    schedule(0);
    return stop;
  }, [id, running, requestDriven, onAgenda]);
  const stop = useCallback(() => stopCurrent.current(), []);
  return { error, stop };
}
