import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { createLocalVoice, isWaveAudio, localVoiceStatus, LOCAL_SPEAKERS, localVoiceFingerprint } from '../server/local-voice.mjs';

function wav() {
  const b = Buffer.alloc(64); b.write('RIFF'); b.writeUInt32LE(56, 4); b.write('WAVE', 8);
  b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(22050, 24); b.writeUInt32LE(44100, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(20, 40); return b;
}
function fixture(t, { ready = true, onRequest, ...options } = {}) {
  const children = [], requests = [];
  const spawnImpl = (exe, args, opts) => {
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.killed = false;
    child.reply = (input, extra = {}) => child.stdout.write(JSON.stringify({ id: input.id, audio: wav().toString('base64'), ...extra }) + '\n');
    child.stdin = new Writable({ write(chunk, _encoding, done) {
      const input = JSON.parse(chunk.toString()); requests.push(input); done();
      if (onRequest) onRequest(input, child, { exe, args, options: opts });
      else queueMicrotask(() => child.reply(input));
    } });
    child.kill = () => { child.killed = true; queueMicrotask(() => child.emit('close', 1)); return true; };
    children.push(child);
    if (ready) queueMicrotask(() => child.stdout.write('{"ready":true}\n'));
    return child;
  };
  const synthesize = createLocalVoice({ status: () => ({ configured: true }), spawnImpl, ...options });
  t.after(() => synthesize.close());
  return { children, requests, synthesize };
}

test('local speech requires explicit configuration and four distinct speakers', () => {
  assert.equal(localVoiceStatus({}).configured, false);
  assert.equal(localVoiceStatus({ VTO_LOCAL_VOICE: 'false' }).configured, false);
  assert.equal(new Set(Object.values(LOCAL_SPEAKERS)).size, 4);
  assert.equal(localVoiceFingerprint({}), localVoiceFingerprint({}));
  assert.notEqual(localVoiceFingerprint({ VTO_VOICE_THREADS: '1' }), localVoiceFingerprint({ VTO_VOICE_THREADS: '2' }));
});

test('warm isolated worker loads once and serves multiple JSON requests', async (t) => {
  const f = fixture(t, { onRequest(input, child, { exe, args, options }) {
    assert.ok(exe.endsWith('python.exe') || exe.endsWith('python'));
    assert.equal(args[0], '-I'); assert.ok(args[1].endsWith('tts_worker.py')); assert.equal(args[3], '2');
    assert.equal(options.windowsHide, true);
    assert.ok(!Object.keys(options.env).some((key) => /KEY|TOKEN|SECRET|PASSWORD|ENDPOINT/i.test(key)));
    child.reply(input);
  } });
  assert.equal(await f.synthesize.warm(), true); assert.equal(f.requests.length, 0);
  const text = 'Een Nederlandse vraag; geen shellcode.';
  assert.ok(isWaveAudio(await f.synthesize({ text, agent: 'challenger' })));
  assert.ok(isWaveAudio(await f.synthesize({ text, agent: 'analyst' })));
  assert.equal(f.children.length, 1);
  assert.deepEqual(f.requests.map((input) => input.speaker), [2, 1]);
  assert.equal(f.requests[0].text, text);
});

test('phrase metadata preserves UTF16 indices and drops invalid timings', async (t) => {
  const timings = [[0, 1.5, 0, 8], [1.5, 2, 9, 13]];
  const f = fixture(t, { onRequest(input, child) { child.reply(input, { timings, captionMode: 'segments' }); } });
  const response = await f.synthesize({ text: 'Hallo 😀 dag.' });
  assert.deepEqual(response.vtoTimings, timings);
  assert.equal(response.vtoCaptionMode, 'segments');
  const invalid = await f.synthesize({ text: 'Kort' });
  assert.equal(invalid.vtoTimings, undefined);
  assert.equal(invalid.vtoCaptionMode, undefined);
});

test('invalid text and already cancelled requests never start a worker', async (t) => {
  const f = fixture(t);
  assert.equal(await f.synthesize({ text: '' }), null);
  assert.equal(await f.synthesize({ text: 'x'.repeat(6001) }), null);
  await assert.rejects(f.synthesize({ text: 'Hallo', signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(f.children.length, 0);
});

test('worker crashes recover on next request without returning fake audio', async (t) => {
  let requests = 0;
  const f = fixture(t, { onRequest(input, child) { if (++requests === 1) child.emit('close', 1); else child.reply(input); } });
  assert.equal(await f.synthesize({ text: 'Eerste poging' }), null);
  assert.ok(isWaveAudio(await f.synthesize({ text: 'Tweede poging' })));
  assert.equal(f.children.length, 2);
});

test('one cancelled shared consumer does not kill the other consumer', async (t) => {
  const entered = Promise.withResolvers();
  const f = fixture(t, { onRequest(input, child) { entered.resolve({ input, child }); } });
  const controller = new AbortController();
  const first = f.synthesize({ text: 'Dezelfde bijdrage', signal: controller.signal });
  const second = f.synthesize({ text: 'Dezelfde bijdrage' });
  const { input, child } = await entered.promise;
  controller.abort(); await assert.rejects(first, { name: 'AbortError' });
  assert.equal(child.killed, false); child.reply(input);
  assert.ok(isWaveAudio(await second)); assert.equal(f.requests.length, 1);
});

test('last cancellation kills inference and a later request recovers', async (t) => {
  const entered = Promise.withResolvers(); let calls = 0;
  const f = fixture(t, { onRequest(input, child) { if (++calls === 1) entered.resolve(child); else child.reply(input); } });
  const controller = new AbortController();
  const pending = f.synthesize({ text: 'Stop deze bijdrage', signal: controller.signal });
  const child = await entered.promise;
  controller.abort(); await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(child.killed, true);
  assert.ok(isWaveAudio(await f.synthesize({ text: 'Een nieuwe bijdrage' })));
  assert.equal(f.children.length, 2);
});

test('warm startup and inference have bounded deadlines', async (t) => {
  const startup = fixture(t, { ready: false, warmTimeoutMs: 15 });
  assert.equal(await startup.synthesize.warm(), false); assert.equal(startup.children[0].killed, true);
  const inference = fixture(t, { onRequest() {}, timeoutMs: 15 });
  assert.equal(await inference.synthesize({ text: 'Een korte bijdrage' }), null);
  assert.equal(inference.children[0].killed, true);
});

test('malformed worker frames fail safely and shutdown kills warmed workers', async (t) => {
  const f = fixture(t, { onRequest(_input, child) { child.stdout.write('not-json\n'); } });
  assert.equal(await f.synthesize({ text: 'Hallo' }), null); assert.equal(f.children[0].killed, true);
  assert.equal(await f.synthesize.warm(), true);
  await f.synthesize.close(); assert.equal(f.children.at(-1).killed, true);
  assert.equal(await f.synthesize.warm(), false);
});
