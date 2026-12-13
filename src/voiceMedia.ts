import { ApiError, notifyUnauthorized } from './api.ts';

export type VoiceTiming = [number, number, number, number];
export interface VoicePayload { blob: Blob; timings: VoiceTiming[]; captionMode: 'segments' | null }
export interface SavedVoiceTurn { id: string; text: string }

export function parseVoiceTimings(header: string | null, textLength: number): VoiceTiming[] {
  if (!header || header.length > 6144) return [];
  try {
    const rows: unknown = JSON.parse(header);
    if (!Array.isArray(rows) || !rows.length || rows.length > 128) return [];
    const result: VoiceTiming[] = []; let timeEnd = 0; let charEnd = 0;
    for (const row of rows) {
      if (!Array.isArray(row) || row.length !== 4 || !row.every(value => typeof value === 'number' && Number.isFinite(value))) return [];
      const [start, end, from, to] = row as VoiceTiming;
      if (start < timeEnd || end <= start || end > 3600 || !Number.isInteger(from) || !Number.isInteger(to) || from < charEnd || to <= from || to > textLength) return [];
      result.push([start, end, from, to]); timeEnd = end; charEnd = to;
    }
    return result;
  } catch { return []; }
}
export function parseCaptionMode(header: string | null, timings: VoiceTiming[], text: string): 'segments' | null {
  if (header?.trim().toLowerCase() !== 'segments' || !timings.length) return null;
  const splitsPair = (index: number) => index > 0 && index < text.length && text.charCodeAt(index - 1) >= 0xd800 && text.charCodeAt(index - 1) <= 0xdbff && text.charCodeAt(index) >= 0xdc00 && text.charCodeAt(index) <= 0xdfff;
  let previousEnd = 0;
  for (const [, , start, end] of timings) {
    if (end - start > 96 || splitsPair(start) || splitsPair(end) || text.slice(previousEnd, start).trim() || !text.slice(start, end).trim()) return null;
    previousEnd = end;
  }
  return text.slice(previousEnd).trim() ? null : 'segments';
}
export function captionAtSegment(text: string, timings: VoiceTiming[], currentTime: number): string {
  if (!Number.isFinite(currentTime)) return '';
  let selected: VoiceTiming | undefined;
  for (const row of timings) { if (currentTime < row[0]) break; selected = row; }
  return selected ? text.slice(selected[2], selected[3]) : '';
}
export function voicePosition(textLength: number, currentTime: number, duration: number, timings: VoiceTiming[] = []) {
  const time = Number.isFinite(currentTime) ? Math.max(0, currentTime) : 0;
  const length = Math.max(0, textLength);
  const totalTime = Number.isFinite(duration) && duration > 0 ? duration : timings.at(-1)?.[1] || 0;
  const progress = totalTime > 0 ? Math.max(0, Math.min(1, time / totalTime)) : 0;
  if (!timings.length) return { charIndex: Math.min(length, Math.floor(progress * length)), progress };
  let charIndex = timings[0][2];
  for (const [start, end, from, to] of timings) {
    if (time < start) break;
    charIndex = time >= end ? to : Math.floor(from + (to - from) * ((time - start) / (end - start)));
    if (time < end) break;
  }
  return { charIndex: Math.max(0, Math.min(length, charIndex)), progress };
}

export function waitForVoice<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new DOMException('Afgebroken', 'AbortError'));
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener('abort', abort); reject(new DOMException('Afgebroken', 'AbortError')); };
    signal.addEventListener('abort', abort, { once: true });
    promise.then(value => { signal.removeEventListener('abort', abort); resolve(value); }, error => { signal.removeEventListener('abort', abort); reject(error); });
  });
}

type Priority = 'playback' | 'prefetch';
type PendingVoice = { controller: AbortController; promise: Promise<VoicePayload>; priority: Priority };
export class VoicePreparation {
  private readonly cache = new Map<string, VoicePayload>();
  private readonly pending = new Map<string, PendingVoice>();
  private bytes = 0;
  private epoch = 0;
  private readonly fetcher: typeof fetch;
  private readonly maxBytes: number;
  private readonly maxEntries: number;
  constructor(fetcher: typeof fetch = fetch, maxBytes = 12 * 1024 * 1024, maxEntries = 3) { this.fetcher = fetcher.bind(globalThis); this.maxBytes = maxBytes; this.maxEntries = maxEntries; }
  private key(turn: SavedVoiceTurn, sessionId: string) { return sessionId + '\u0000' + turn.id + '\u0000' + turn.text; }
  private remember(key: string, payload: VoicePayload) {
    if (payload.blob.size > this.maxBytes) return;
    while (this.cache.size >= this.maxEntries || this.bytes + payload.blob.size > this.maxBytes) {
      const oldest = this.cache.keys().next().value; if (oldest === undefined) break;
      this.bytes -= this.cache.get(oldest)!.blob.size; this.cache.delete(oldest);
    }
    this.cache.set(key, payload); this.bytes += payload.blob.size;
  }
  request(turn: SavedVoiceTurn, sessionId: string, priority: Priority): Promise<VoicePayload | null> {
    const key = this.key(turn, sessionId);
    const cached = this.cache.get(key);
    if (cached) { this.cache.delete(key); this.cache.set(key, cached); return Promise.resolve(cached); }
    const shared = this.pending.get(key);
    if (shared) { if (priority === 'playback') shared.priority = 'playback'; return shared.promise; }
    if (priority === 'prefetch' && [...this.pending.values()].filter(item => item.priority === 'prefetch').length >= 2) return Promise.resolve(null);
    if (this.pending.size >= 3) {
      if (priority === 'prefetch') return Promise.resolve(null);
      const oldest = [...this.pending].find(([, item]) => item.priority === 'prefetch') || this.pending.entries().next().value;
      if (oldest) { oldest[1].controller.abort(); this.pending.delete(oldest[0]); }
    }
    const controller = new AbortController(); const epoch = this.epoch;
    const request: PendingVoice = { controller, priority, promise: Promise.resolve(null as unknown as VoicePayload) };
    request.promise = (async () => {
      try {
        const response = await this.fetcher('/api/voice', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId, turnId: turn.id, priority }), signal: controller.signal });
        if (response.status === 401) { notifyUnauthorized(); throw new ApiError('Je sessie is verlopen. Log opnieuw in.', 401); }
        if (!response.ok) throw new Error('De ingestelde stem is niet beschikbaar.');
        if (Number(response.headers.get('Content-Length')) > 24 * 1024 * 1024) throw new Error('Het audiobestand is te groot.');
        const blob = await response.blob();
        if (blob.size > 24 * 1024 * 1024) throw new Error('Het audiobestand is te groot.');
        const timings = parseVoiceTimings(response.headers.get('X-VTO-Timing'), turn.text.length);
        const payload: VoicePayload = { blob, timings, captionMode: parseCaptionMode(response.headers.get('X-VTO-Captions'), timings, turn.text) };
        if (epoch === this.epoch && !controller.signal.aborted) this.remember(key, payload);
        return payload;
      } finally { if (this.pending.get(key) === request) this.pending.delete(key); }
    })();
    this.pending.set(key, request);
    return request.promise;
  }
  clear() { this.epoch++; for (const request of this.pending.values()) request.controller.abort(); this.pending.clear(); this.cache.clear(); this.bytes = 0; }
  snapshot() { return { entries: this.cache.size, bytes: this.bytes, pending: this.pending.size }; }
}
