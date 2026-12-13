import test from 'node:test';
import assert from 'node:assert/strict';
import { topicDateRange, shiftDate, amsterdamToday } from '../src/dateRange.ts';
import { buildCaptionChunks, captionAtCharacter, captionAtTime } from '../src/useVoice.ts';

test('day/week filters use Monday-Sunday across calendar and DST boundaries',()=>{
  assert.deepEqual(topicDateRange('2026-09-10','day'),{from:'2026-09-10',to:'2026-09-10'});
  assert.deepEqual(topicDateRange('2026-09-13','week'),{from:'2026-09-07',to:'2026-09-13'});
  assert.deepEqual(topicDateRange('2026-01-01','week'),{from:'2025-12-29',to:'2026-01-04'});
  assert.equal(shiftDate('2026-03-28',1),'2026-03-29');
  assert.equal(shiftDate('2026-10-25',1),'2026-10-26');
  assert.equal(topicDateRange('2026-02-30','day'),null);
  assert.equal(topicDateRange('','week'),null);
  assert.ok(topicDateRange(amsterdamToday(),'day'));
});
test('captions preserve original wording in small readable chunks',()=>{
  const text=Array.from({length:40},(_,index)=>'woord'+index).join(' ');
  const chunks=buildCaptionChunks(text);
  assert.equal(chunks.length,3);assert.equal(chunks[0].text.split(' ').length,18);
  assert.equal(chunks[1].text.split(' ').length,18);assert.equal(chunks[2].text.split(' ').length,4);
  assert.equal(chunks.map(chunk=>chunk.text).join(' '),text);
  for(const chunk of chunks)assert.equal(text.slice(chunk.start,chunk.end),chunk.text);
  assert.deepEqual(buildCaptionChunks('   '),[]);
  assert.equal(buildCaptionChunks(['één', '  fiscale vraag'].join(String.fromCharCode(10)))[0].text,'één fiscale vraag');
});
test('caption progress clamps boundaries and handles unavailable media timing',()=>{
  const chunks=buildCaptionChunks(Array.from({length:45},(_,index)=>'woord'+index).join(' '));
  assert.equal(captionAtCharacter(chunks,chunks[1].start),chunks[1].text);
  assert.equal(captionAtCharacter(chunks,-4),chunks[0].text);
  assert.equal(captionAtCharacter(chunks,NaN),chunks[0].text);
  assert.equal(captionAtTime(chunks,0,100),chunks[0].text);
  assert.equal(captionAtTime(chunks,100,100),chunks.at(-1).text);
  assert.equal(captionAtTime(chunks,150,100),chunks.at(-1).text);
  assert.equal(captionAtTime(chunks,10,0),chunks[0].text);
  assert.equal(captionAtTime([],10,100),'');
});
