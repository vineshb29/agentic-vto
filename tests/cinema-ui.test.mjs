import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { buildSubtitleChunks, captionAtCharacter } from '../src/useVoice.ts';
import { captionAtSegment, parseCaptionMode, parseVoiceTimings, voicePosition, VoicePreparation, waitForVoice } from '../src/voiceMedia.ts';

const turn = (id = 'turn-1') => ({ id, text: 'Een fiscale vraag met een toetsbare aanname.' });
const audio = (size = 16, timings = '[[0,1,0,10],[1,2,10,30]]') => new Response(new Uint8Array(size), { headers: { 'Content-Type': 'audio/wav', 'X-VTO-Timing': timings } });
function deferredFetch() {
  const calls = [];
  const fetcher = (url, init) => new Promise((resolve, reject) => {
    calls.push({ url, body: JSON.parse(init.body), signal: init.signal, resolve, reject });
    init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
  });
  return { calls, fetcher };
}

test('timing metadata accepts only bounded ordered numeric phrase intervals', () => {
  assert.deepEqual(parseVoiceTimings('[[0,1,0,10],[1,3,10,30]]', 40), [[0,1,0,10],[1,3,10,30]]);
  for (const bad of ['{}', '[null]', '[[0,1,"0",10]]', '[[0,0,0,1]]', '[[0,2,0,10],[1,3,10,20]]', '[[0,1,0,10],[1,2,9,20]]', '[[0,1,0,41]]', '[[0,1,0.5,10]]', '[[0,1e999,0,10]]', '[' + Array(129).fill('[0,1,0,1]').join(',') + ']']) assert.deepEqual(parseVoiceTimings(bad, 40), []);
  assert.deepEqual(parseVoiceTimings(' '.repeat(6145), 40), []);
  assert.deepEqual(parseVoiceTimings(null, 40), []);
});

test('timing metadata permits 128 actual caption intervals but rejects 129', () => {
  const rows = Array.from({ length: 128 }, (_, index) => [index / 2, (index + 1) / 2, index, index + 1]);
  assert.deepEqual(parseVoiceTimings(JSON.stringify(rows), 128), rows);
  assert.equal(parseCaptionMode('segments', rows, 'a'.repeat(128)), 'segments');
  assert.equal(parseVoiceTimings(JSON.stringify(rows.slice(0, 49)), 128).length, 49);
  assert.deepEqual(parseVoiceTimings(JSON.stringify([...rows, [64,64.5,128,129]]), 129), []);
});

test('exact caption stays fixed for unequal measured segment durations', () => {
  const first = 'Kort.'; const second = 'Deze langzamer uitgesproken passage blijft als één volledig ondertitelblok zichtbaar.'; const third = 'Daarna verder.';
  const text = first + ' ' + second + ' ' + third;
  const middle = text.indexOf(second); const last = text.indexOf(third);
  const times = [[0,.25,0,first.length],[.25,17.5,middle,middle+second.length],[17.5,18.1,last,text.length]];
  assert.equal(parseCaptionMode('segments', times, text), 'segments');
  assert.equal(captionAtSegment(text,times,0), first);
  assert.equal(captionAtSegment(text,times,.249999), first);
  for (const time of [.25,.5,2,8,16,17.499999]) assert.equal(captionAtSegment(text,times,time), second);
  assert.notEqual(voicePosition(text.length,1,18.1,times).charIndex,voicePosition(text.length,16,18.1,times).charIndex);
  assert.equal(captionAtSegment(text,times,17.5),third);
  assert.equal(captionAtSegment(text,times,18.1),third);
  assert.equal(captionAtSegment(text,times,.1),first);
});

test('caption boundaries preserve exact UTF-16 text and hold over silent gaps', () => {
  const first = 'Eén 😀\n  fiscale vraag.'; const second = 'Tweede stap met € 100.';
  const text = '  ' + first + '\n  ' + second + '  ';
  const start = text.indexOf(first); const next = text.indexOf(second);
  const times = [[.1,1,start,start+first.length],[2.5,6,next,next+second.length]];
  assert.equal(parseCaptionMode('segments',times,text),'segments');
  assert.equal(captionAtSegment(text,times,.099),'');
  assert.equal(captionAtSegment(text,times,.1),first);
  assert.equal(captionAtSegment(text,times,1),first);
  assert.equal(captionAtSegment(text,times,2.499999),first);
  assert.equal(captionAtSegment(text,times,2.5),second);
  assert.equal(captionAtSegment(text,times,NaN),'');
  assert.equal(captionAtSegment(text,times,-1),'');
  assert.equal(captionAtSegment(text,[],3),'');
});

test('segment mode rejects unsafe oversized incomplete or unmarked spans', () => {
  const text = '😀 test'; const correct = [[0,1,0,text.length]];
  assert.equal(parseCaptionMode(null,correct,text),null);
  assert.equal(parseCaptionMode('words',correct,text),null);
  assert.equal(parseCaptionMode('segments',[],text),null);
  assert.equal(parseCaptionMode('segments',[[0,1,0,1],[1,2,1,text.length]],text),null);
  assert.equal(parseCaptionMode('segments',[[0,1,0,97]],'a'.repeat(97)),null);
  assert.equal(parseCaptionMode('segments',[[0,1,2,6]],'x middle'),null);
  assert.equal(parseCaptionMode('segments',[[0,1,0,1]],'a missing'),null);
  assert.equal(parseCaptionMode('segments',[[0,1,0,1],[1,2,4,5]],'a b c'),null);
});

test('spoken position follows phrase times and holds through silence', () => {
  const times = [[0,2,0,20],[3,4,20,60]];
  assert.deepEqual(voicePosition(60, 1, 4, times), { charIndex: 10, progress: .25 });
  assert.deepEqual(voicePosition(60, 2.5, 4, times), { charIndex: 20, progress: .625 });
  assert.deepEqual(voicePosition(60, 3.5, 4, times), { charIndex: 40, progress: .875 });
  assert.deepEqual(voicePosition(60, 9, 4, times), { charIndex: 60, progress: 1 });
  assert.deepEqual(voicePosition(60, -1, 4, times), { charIndex: 0, progress: 0 });
  assert.deepEqual(voicePosition(60, 2, NaN, times), { charIndex: 20, progress: .5 });
  assert.deepEqual(voicePosition(60, 1, 4), { charIndex: 15, progress: .25 });
  assert.deepEqual(voicePosition(60, NaN, 0), { charIndex: 0, progress: 0 });
});

test('cinema subtitles remain small with original UTF-16 offsets', () => {
  const text = 'Een toetsbare hypothese vraagt om onderbouwing. ' + 'belastingplichtige '.repeat(30);
  const chunks = buildSubtitleChunks(text);
  assert.ok(chunks.length > 3);
  for (const chunk of chunks) { assert.ok(chunk.text.length <= 96); assert.equal(text.slice(chunk.start,chunk.end),chunk.text); assert.equal(captionAtCharacter(chunks,chunk.start),chunk.text); }
  const long = 'a'.repeat(205) + '😀'.repeat(8);
  const longChunks = buildSubtitleChunks(long, 31);
  assert.equal(longChunks.map(chunk=>chunk.text).join(''),long);
  assert.ok(longChunks.every(chunk=>{const code=chunk.text.charCodeAt(chunk.text.length-1);return chunk.text.length<=31 && !(code>=0xd800&&code<=0xdbff);}));
  assert.deepEqual(buildSubtitleChunks('  '),[]);
});

test('native-style fetch keeps the global receiver for default and injected clients', async () => {
  let calls = 0;
  function nativeStyleFetch(url, init) {
    if (this !== globalThis) throw new TypeError('Illegal invocation');
    assert.equal(url, '/api/voice'); assert.equal(init.method, 'POST'); calls++;
    return Promise.resolve(audio());
  }
  const originalFetch = globalThis.fetch;
  let defaultClient;
  try { globalThis.fetch = nativeStyleFetch; defaultClient = new VoicePreparation(); }
  finally { globalThis.fetch = originalFetch; }
  const injectedClient = new VoicePreparation(nativeStyleFetch);
  try {
    assert.equal((await defaultClient.request(turn(), 'default-session', 'playback')).blob.size, 16);
    assert.equal((await injectedClient.request(turn(), 'injected-session', 'prefetch')).blob.size, 16);
    assert.equal(calls, 2);
  } finally { defaultClient.clear(); injectedClient.clear(); }
});

test('playback joins one prepared request and reuses its validated blob', async () => {
  const { calls, fetcher } = deferredFetch(); const client = new VoicePreparation(fetcher);
  const prepared = client.request(turn(), 'session', 'prefetch');
  const played = client.request(turn(), 'session', 'playback');
  assert.equal(prepared, played); assert.equal(calls.length, 1);
  assert.equal(calls[0].body.priority, 'prefetch'); assert.equal(calls[0].body.sessionId, 'session'); assert.equal(calls[0].body.turnId, 'turn-1'); assert.equal('text' in calls[0].body, false);
  calls[0].resolve(audio()); const result = await played;
  assert.deepEqual(result.timings, [[0,1,0,10],[1,2,10,30]]);
  assert.equal(await client.request(turn(), 'session', 'playback'), result); assert.equal(calls.length, 1);
  assert.deepEqual(client.snapshot(), { entries: 1, bytes: 16, pending: 0 }); client.clear();
});

test('prefetched exact-caption mode survives cache reuse without affecting ordering', async () => {
  const text = 'Eerst het bewijs. Daarna de nuance.'; const split = text.indexOf('Daarna');
  const times = [[0,2,0,split-1],[2,7,split,text.length]];
  let calls = 0;
  const client = new VoicePreparation(async () => { calls++; return new Response(new Uint8Array(16),{headers:{'Content-Type':'audio/wav','X-VTO-Captions':'segments','X-VTO-Timing':JSON.stringify(times)}}); });
  const saved = {id:'segmented-turn',text};
  const prepared = await client.request(saved,'session','prefetch');
  assert.equal(prepared.captionMode,'segments');
  assert.equal(captionAtSegment(text,prepared.timings,1.999),'Eerst het bewijs.');
  const played = await client.request(saved,'session','playback');
  assert.equal(played,prepared); assert.equal(calls,1);
  assert.equal(captionAtSegment(text,played.timings,2),'Daarna de nuance.');
  client.clear();
  const legacy = new VoicePreparation(async () => new Response(new Uint8Array(16),{headers:{'X-VTO-Timing':JSON.stringify(times)}}));
  assert.equal((await legacy.request(saved,'session','playback')).captionMode,null); legacy.clear();
});

test('cancelled playback waiter does not cancel another prepared consumer', async () => {
  const { calls, fetcher } = deferredFetch(); const client = new VoicePreparation(fetcher);
  const shared = client.request(turn(), 'session', 'prefetch'); const controller = new AbortController();
  const waiter = waitForVoice(shared, controller.signal); controller.abort();
  await assert.rejects(waiter, { name: 'AbortError' }); assert.equal(calls[0].signal.aborted, false);
  calls[0].resolve(audio()); assert.equal((await shared).blob.size, 16); client.clear();
});

test('preparation is bounded to two ahead plus playback and stop clears all', async () => {
  const { calls, fetcher } = deferredFetch(); const client = new VoicePreparation(fetcher);
  const first = client.request(turn('0'), 'session', 'playback'); const second = client.request(turn('1'), 'session', 'prefetch'); const third = client.request(turn('2'), 'session', 'prefetch');
  assert.equal(await client.request(turn('3'), 'session', 'prefetch'), null); assert.equal(calls.length, 3);
  const settled = Promise.allSettled([first, second, third]); client.clear();
  assert.ok(calls.every(call=>call.signal.aborted)); assert.ok((await settled).every(result=>result.status==='rejected'));
  assert.deepEqual(client.snapshot(), { entries: 0, bytes: 0, pending: 0 });
});

test('client byte LRU stays bounded and text is part of its key', async () => {
  let calls = 0; const client = new VoicePreparation(async () => { calls++; return audio(16); }, 32, 3);
  await client.request(turn('1'), 's', 'playback'); await client.request(turn('2'), 's', 'prefetch');
  await client.request(turn('1'), 's', 'playback'); await client.request(turn('3'), 's', 'prefetch');
  assert.deepEqual(client.snapshot(), { entries: 2, bytes: 32, pending: 0 }); assert.equal(calls, 3);
  await client.request(turn('2'), 's', 'playback'); assert.equal(calls, 4);
  await client.request({ ...turn('2'), text: 'Ander opgeslagen tekstbeeld.' }, 's', 'playback'); assert.equal(calls, 5);
  assert.ok(client.snapshot().bytes <= 32); client.clear();
});

test('failed preparation remains retryable and bad timing safely falls back', async () => {
  let calls = 0; const client = new VoicePreparation(async () => ++calls === 1 ? new Response('', { status: 503 }) : audio(16, 'not-json'));
  await assert.rejects(client.request(turn(), 's', 'prefetch'));
  assert.deepEqual(client.snapshot(), { entries: 0, bytes: 0, pending: 0 });
  const result = await client.request(turn(), 's', 'playback'); assert.deepEqual(result.timings, []); assert.equal(calls, 2); client.clear();
});

test('late preparation cannot repopulate a disposed cache', async () => {
  let release; const client = new VoicePreparation(() => new Promise(resolve=>{release=resolve;}));
  const request = client.request(turn(), 's', 'prefetch'); client.clear(); release(audio()); await request;
  assert.deepEqual(client.snapshot(), { entries: 0, bytes: 0, pending: 0 });
});

test('cinema keeps visual ownership, readiness, modal and viewport contracts', async () => {
  const source = async name => readFile(new URL('../src/'+name, import.meta.url),'utf8');
  const [theatre,dialog,css,app,voice] = await Promise.all(['Theatre.tsx','Dialog.tsx','cinema.css','App.tsx','useVoice.ts'].map(source));
  assert.ok(theatre.includes('const subtitle = voice.caption;')); assert.equal(theatre.includes('screenChunks'),false);
  assert.ok(voice.includes('const chunks = buildSubtitleChunks(turn.text);'));
  assert.ok(voice.includes("payload.captionMode === 'segments' ? captionAtSegment(turn.text, payload.timings, audio.currentTime)"));
  assert.ok(voice.includes('audio.onended = () => finish(true)'));
  assert.ok(voice.includes("setPaused(false); setCaption('')"));
  for (const marker of ['diagram={displayedTurn?.diagram}', 'cues={displayedTurn?.visualCues}', 'if (!health || !enabled', 'entries.slice(index + 1, index + 3)', 'data-turn-id={displayedTurn?.id}', 'cinema-subtitles', 'canClose={canLeaveReport}']) assert.ok(theatre.includes(marker),marker);
  for (const marker of ['dialog.showModal()', 'onCancel=', 'returnFocus.current?.focus']) assert.ok(dialog.includes(marker),marker);
  for (const marker of ['height: 100dvh', 'minmax(0, 42fr) minmax(0, 58fr)', '@media(max-width: 700px)']) assert.ok(css.includes(marker),marker);
  assert.ok(app.includes('agendas?summary=1')); assert.ok(app.includes('sessions?summary=1'));
});
