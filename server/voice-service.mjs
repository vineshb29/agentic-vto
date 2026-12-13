import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { AppError } from './store.mjs';

export function audioType(bytes) {
  if (!Buffer.isBuffer(bytes)) return null;
  if (bytes.length >= 44 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WAVE') return 'audio/wav';
  if ((bytes.length >= 10 && bytes.toString('ascii', 0, 3) === 'ID3') || (bytes.length >= 4 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)) return 'audio/mpeg';
  return null;
}

export function validateTimings(value, textLength) {
  if (!Array.isArray(value) || !value.length || value.length > 128) return undefined;
  let end = 0, charEnd = 0;
  for (const row of value) {
    if (!Array.isArray(row) || row.length !== 4 || !row.every(Number.isFinite)) return undefined;
    const [start, stop, first, last] = row;
    if (start < end || stop <= start || stop > 1800 || !Number.isInteger(first) || !Number.isInteger(last) || first < charEnd || last <= first || last > textLength) return undefined;
    end = stop; charEnd = last;
  }
  const rows = value.map((row) => [...row]);
  return Buffer.byteLength(JSON.stringify(rows)) <= 6144 ? rows : undefined;
}

export function validateCaptionMode(mode, timings, text) {
  if (mode !== 'segments' || typeof text !== 'string' || !validateTimings(timings, text.length)) return undefined;
  let end = 0;
  const splitsPair = index => index > 0 && index < text.length && /[\uD800-\uDBFF]/.test(text[index - 1]) && /[\uDC00-\uDFFF]/.test(text[index]);
  for (const [, , first, last] of timings) {
    if (last - first > 96 || splitsPair(first) || splitsPair(last) || text.slice(end, first).trim() || !text.slice(first, last).trim()) return undefined;
    end = last;
  }
  return text.slice(end).trim() ? undefined : 'segments';
}

const stopped = () => new DOMException('Spraak gestopt.', 'AbortError');
const unavailable = () => new AppError(503, 'De voorleesstem is niet beschikbaar. Gebruik desgewenst de browserstem.');

export function createVoiceService({ synthesize, fingerprint = () => 'default', maxBytes = 64 * 1024 * 1024,
  maxEntries = 128, maxPending = 8, maxConcurrent = 1, maxWaiters = 32, timeoutMs = 45000, onCreate = () => {} } = {}) {
  if (typeof synthesize !== 'function') throw new TypeError('synthesize is required');
  const cache = new Map(), tasks = new Map();
  const queue = [];
  let bytes = 0, active = 0, closed = false;
  maxConcurrent = Math.max(1, Math.min(2, maxConcurrent));

  function remember(key, value) {
    if (maxEntries < 1 || value.audio.length > maxBytes) return;
    while (cache.size && (bytes + value.audio.length > maxBytes || cache.size >= maxEntries)) {
      const first = cache.keys().next().value;
      bytes -= cache.get(first).audio.length; cache.delete(first);
    }
    cache.set(key, value); bytes += value.audio.length;
  }

  function finishWaiter(task, waiter, value, error) {
    task.waiters.delete(waiter);
    waiter.signal?.removeEventListener('abort', waiter.abort);
    if (error) waiter.reject(error);
    else waiter.resolve({ ...value, cache: waiter.cache });
  }

  function drain() {
    if (closed) return;
    while (active < maxConcurrent && queue.length) {
      const position = queue.findIndex((task) => task.priority === 'playback');
      const [task] = queue.splice(position < 0 ? 0 : position, 1);
      if (!task.waiters.size) continue;
      task.running = true; active += 1;
      task.promise = execute(task).finally(() => { active -= 1; drain(); });
    }
  }

  async function execute(task) {
    const start = performance.now();
    let abortListener;
    const timer = setTimeout(() => task.controller.abort(unavailable()), timeoutMs);
    try {
      const aborted = new Promise((_, reject) => {
        abortListener = () => reject(task.controller.signal.reason || stopped());
        task.controller.signal.addEventListener('abort', abortListener, { once: true });
      });
      const audio = await Promise.race([
        Promise.resolve().then(() => synthesize({ text: task.text, agent: task.agent, signal: task.controller.signal, priority: task.priority })), aborted,
      ]);
      if (task.controller.signal.aborted) throw task.controller.signal.reason;
      const type = audioType(audio);
      if (!type || audio.length > 8 * 1024 * 1024) throw unavailable();
      const timings = validateTimings(audio.vtoTimings, task.text.length);
      const captionMode = validateCaptionMode(audio.vtoCaptionMode, timings, task.text);
      const value = { audio, type, timings, captionMode, milliseconds: Math.round(performance.now() - start) };
      if (task.waiters.size) remember(task.key, value);
      for (const waiter of [...task.waiters]) finishWaiter(task, waiter, value);
    } catch (error) {
      const safe = error?.name === 'AbortError' ? stopped() : unavailable();
      for (const waiter of [...task.waiters]) finishWaiter(task, waiter, null, safe);
    } finally {
      clearTimeout(timer);
      task.controller.signal.removeEventListener('abort', abortListener);
      if (tasks.get(task.key) === task) tasks.delete(task.key);
    }
  }

  function prepare({ text, agent = 'chair', priority = 'playback', signal } = {}) {
    if (closed) return Promise.reject(new AppError(503, 'De voorleesdienst is afgesloten.'));
    if (signal?.aborted) return Promise.reject(stopped());
    if (typeof text !== 'string' || !text.trim() || text.length > 6000) return Promise.reject(unavailable());
    const key = createHash('sha256').update(JSON.stringify(['caption-transport-v3', typeof fingerprint === 'function' ? fingerprint() : fingerprint, agent, text])).digest('hex');
    if (cache.has(key)) {
      const value = cache.get(key); cache.delete(key); cache.set(key, value);
      return Promise.resolve({ ...value, cache: 'hit', milliseconds: 0 });
    }
    let task = tasks.get(key);
    const shared = Boolean(task);
    if (!task) {
      if (tasks.size >= maxPending + maxConcurrent) return Promise.reject(new AppError(429, 'De voorleeswachtrij is vol. Probeer het zo opnieuw.'));
      onCreate();
      task = { key, text, agent, priority, controller: new AbortController(), waiters: new Set(), running: false, promise: null };
      tasks.set(key, task); queue.push(task);
    } else if (priority === 'playback') task.priority = 'playback';
    if (task.waiters.size >= maxWaiters) return Promise.reject(new AppError(429, 'Er wachten al te veel verzoeken op deze bijdrage.'));
    const pending = new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal, cache: shared ? 'shared' : 'miss', abort: null };
      waiter.abort = () => {
        finishWaiter(task, waiter, null, stopped());
        if (!task.waiters.size) {
          if (tasks.get(key) === task) tasks.delete(key);
          const position = queue.indexOf(task);
          if (position >= 0) queue.splice(position, 1);
          task.controller.abort(stopped());
        }
      };
      task.waiters.add(waiter);
      signal?.addEventListener('abort', waiter.abort, { once: true });
      if (signal?.aborted) waiter.abort();
    });
    drain();
    return pending;
  }

  return {
    prepare,
    get stats() { return { active, pending: queue.length, cacheEntries: cache.size, cacheBytes: bytes, inflight: tasks.size }; },
    async close() {
      closed = true;
      const current = [...tasks.values()];
      for (const task of current) {
        task.controller.abort(stopped());
        for (const waiter of [...task.waiters]) finishWaiter(task, waiter, null, stopped());
      }
      queue.length = 0; tasks.clear(); cache.clear(); bytes = 0;
      await Promise.allSettled(current.map((task) => task.promise));
    },
  };
}
