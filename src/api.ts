export const AUTH_REQUIRED_EVENT = 'vto:auth-required';
export const STOP_AUDIO_EVENT = 'vto:stop-audio';
export class ApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) { super(message); this.name = 'ApiError'; this.status = status; }
}
export function notifyUnauthorized() { if (typeof window !== 'undefined') window.dispatchEvent(new Event(AUTH_REQUIRED_EVENT)); }
export function stopPrivateAudio() { if (typeof window !== 'undefined') { window.dispatchEvent(new Event(STOP_AUDIO_EVENT)); window.speechSynthesis?.cancel(); } }
export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const json = !!init.body || ['POST', 'PUT', 'PATCH', 'DELETE'].includes((init.method || 'GET').toUpperCase());
  const response = await fetch('/api' + path, { credentials: 'same-origin', ...init, headers: { ...(json ? { 'Content-Type': 'application/json' } : {}), ...init.headers } });
  if (!response.ok) {
    if (response.status === 401 && !path.startsWith('/auth/')) notifyUnauthorized();
    const body = await response.json().catch(() => null);
    throw new ApiError(typeof body?.error === 'string' ? body.error : 'De aanvraag is niet gelukt. Probeer het opnieuw.', response.status);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}
export function errorText(error: unknown): string { return error instanceof Error ? error.message : 'Er ging iets mis. Probeer het opnieuw.'; }
export function isAbort(error: unknown): boolean { return error instanceof Error && error.name === 'AbortError'; }
export function safeUrl(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) ? url.href : undefined; } catch { return undefined; }
}
export function dateLabel(value: string | null): string {
  if (!value || Number.isNaN(Date.parse(value))) return 'Datum niet vermeld';
  return new Intl.DateTimeFormat('nl-NL', { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(value));
}
export const sessionHref = (id: string) => '#overleg/' + encodeURIComponent(id);
export const topicHref = (id: string) => '#onderwerp/' + encodeURIComponent(id);
