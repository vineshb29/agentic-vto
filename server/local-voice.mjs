import { existsSync, statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createVoiceService, validateTimings, validateCaptionMode } from './voice-service.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
export const LOCAL_SPEAKERS = Object.freeze({ chair: 0, analyst: 1, challenger: 2, practitioner: 3 });
export function voicePaths() {
  return {
    python: join(ROOT, '.local', 'voice-venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'),
    model: join(ROOT, '.local', 'voices', 'nl_NL-mls-medium.onnx'),
    worker: join(ROOT, 'server', 'tts_worker.py'),
    segments: join(ROOT, 'server', 'speech_segments.py'),
  };
}
export function localVoiceStatus(config = {}) {
  const paths = voicePaths();
  const configured = config.VTO_LOCAL_VOICE === 'true' && Object.values(paths).every(existsSync) && existsSync(paths.model + '.json');
  return { configured, message: configured ? 'Lokale Nederlandse AI-stemmen. Spraaksynthese gebeurt op dit apparaat.' : 'Lokale stem niet geïnstalleerd of ingeschakeld.' };
}
export function localVoiceFingerprint(config = {}) {
  const paths = voicePaths();
  const identity = ['piper-caption-v3', config.VTO_LOCAL_VOICE, config.VTO_VOICE_THREADS || '2'];
  for (const path of [...Object.values(paths), paths.model + '.json']) {
    try { const stat = statSync(path); identity.push(path, stat.size, stat.mtimeMs); }
    catch { identity.push(path, 'missing'); }
  }
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}
export function isWaveAudio(bytes) {
  return Buffer.isBuffer(bytes) && bytes.length > 44 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WAVE';
}
const abortError = () => new DOMException('Spraak gestopt.', 'AbortError');
const workerError = () => new Error('De lokale voorleesstem is tijdelijk niet beschikbaar.');

export function createLocalVoice({ spawnImpl = spawn, status = localVoiceStatus, timeoutMs = 80000, warmTimeoutMs = 30000, threads = 2 } = {}) {
  let worker = null, sequence = 0, closed = false;
  let stopping = Promise.resolve();
  const threadCount = Math.max(1, Math.min(4, Math.trunc(Number(threads)) || 2));

  function terminate(state, error = workerError()) {
    if (!state || state.failed) return;
    state.failed = true;
    clearTimeout(state.timer);
    state.ready.reject(error);
    state.pending?.reject(error); state.pending = null;
    if (worker === state) worker = null;
    if (!state.exited) state.child.kill();
    stopping = state.exit.promise;
  }

  function frame(state, line) {
    if (state.failed) return;
    let message;
    try { message = JSON.parse(line.toString('utf8')); } catch { terminate(state); return; }
    if (message.ready === true && !state.loaded) {
      state.loaded = true; clearTimeout(state.timer); state.ready.resolve(state); return;
    }
    const pending = state.pending;
    if (!pending || message.id !== pending.id || message.error || typeof message.audio !== 'string' || message.audio.length > 11200000 || !/^[A-Za-z0-9+/]*={0,2}$/.test(message.audio)) {
      terminate(state); return;
    }
    const audio = Buffer.from(message.audio, 'base64');
    if (!isWaveAudio(audio) || audio.length > 8 * 1024 * 1024) { terminate(state); return; }
    const timings = validateTimings(message.timings, pending.textLength);
    if (timings) audio.vtoTimings = timings;
    const captionMode = validateCaptionMode(message.captionMode, timings, pending.text);
    if (captionMode) audio.vtoCaptionMode = captionMode;
    state.pending = null; pending.resolve(audio);
  }

  async function ensureWorker() {
    await stopping;
    if (closed) throw workerError();
    if (worker && !worker.failed) return worker.ready.promise;
    const paths = voicePaths();
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/KEY|TOKEN|SECRET|PASSWORD|ENDPOINT/i.test(key)));
    Object.assign(env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', OMP_NUM_THREADS: String(threadCount), OPENBLAS_NUM_THREADS: String(threadCount) });
    const child = spawnImpl(paths.python, ['-I', paths.worker, paths.model, String(threadCount)], { cwd: ROOT, windowsHide: true, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const state = { child, ready: Promise.withResolvers(), exit: Promise.withResolvers(), pending: null,
      loaded: false, failed: false, exited: false, timer: null, parts: [], size: 0 };
    worker = state;
    state.ready.promise.catch(() => {});
    state.timer = setTimeout(() => terminate(state), warmTimeoutMs);
    child.stdout.on('data', (chunk) => {
      if (state.failed) return;
      let offset = 0;
      while (offset < chunk.length) {
        const end = chunk.indexOf(10, offset);
        const part = chunk.subarray(offset, end < 0 ? chunk.length : end);
        state.size += part.length;
        if (state.size > 12 * 1024 * 1024) { terminate(state); return; }
        state.parts.push(part);
        if (end < 0) break;
        const line = Buffer.concat(state.parts, state.size);
        state.parts = []; state.size = 0;
        if (line.length) frame(state, line);
        offset = end + 1;
      }
    });
    child.stderr.on('data', () => {});
    child.once('error', () => terminate(state));
    child.stdin.on('error', () => terminate(state));
    child.once('close', () => {
      state.exited = true; state.exit.resolve(); terminate(state);
    });
    return state.ready.promise;
  }

  async function generate({ text, agent, signal }) {
    const abort = () => terminate(worker, abortError());
    signal.addEventListener('abort', abort, { once: true });
    try {
      if (signal.aborted) throw abortError();
      const state = await ensureWorker();
      if (signal.aborted) throw abortError();
      return await new Promise((resolve, reject) => {
        const id = ++sequence;
        state.pending = { id, text, textLength: text.length, resolve, reject };
        state.child.stdin.write(JSON.stringify({ id, text, speaker: LOCAL_SPEAKERS[agent] ?? 0 }) + '\n', (error) => { if (error) terminate(state); });
      });
    } finally { signal.removeEventListener('abort', abort); }
  }

  // The HTTP service owns the shared byte cache; this inner queue also bounds direct callers.
  const service = createVoiceService({ synthesize: generate, maxBytes: 0, maxEntries: 0, maxConcurrent: 1, maxPending: 8, timeoutMs });
  const synthesize = async ({ text, agent, signal, priority, config = {} } = {}) => {
    if (!status(config).configured) return null;
    if (signal?.aborted) throw abortError();
    try { return (await service.prepare({ text, agent, signal, priority })).audio; }
    catch (error) { if (error.name === 'AbortError') throw error; return null; }
  };
  synthesize.warm = async ({ config = {} } = {}) => {
    if (!status(config).configured || closed) return false;
    try { await ensureWorker(); return true; } catch { return false; }
  };
  synthesize.close = async () => {
    closed = true;
    await service.close(); terminate(worker, abortError());
    await stopping;
  };
  return synthesize;
}

let singleton;
function local(config = {}) {
  return singleton ||= createLocalVoice({ threads: config.VTO_VOICE_THREADS || 2 });
}
export const synthesizeLocalSpeech = (input = {}) => local(input.config)(input);
export const warmLocalVoice = (input = {}) => local(input.config).warm(input);
export async function closeLocalVoice() {
  const current = singleton; singleton = null;
  await current?.close();
}
