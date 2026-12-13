import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { synthesizeLocalSpeech, localVoiceStatus, isWaveAudio, closeLocalVoice } from '../server/local-voice.mjs';

assert.equal(localVoiceStatus({VTO_LOCAL_VOICE:'true'}).configured,true,'Install the local runtime and Dutch model first.');
await mkdir('.local/voice-samples',{recursive:true});
const report=[];
try {
for(const agent of ['chair','analyst','challenger','practitioner']) {
  const started=Date.now();
  const audio=await synthesizeLocalSpeech({text:'Welkom bij het vaktechnisch overleg. Ik bespreek de fiscale aandachtspunten en toets onze aannames aan de beschikbare bronnen.',agent,config:{VTO_LOCAL_VOICE:'true'}});
  assert.ok(isWaveAudio(audio),agent+' must produce valid WAV');
  let offset=12, data;
  while(offset+8<audio.length){const size=audio.readUInt32LE(offset+4);if(audio.toString('ascii',offset,offset+4)==='data'){data=audio.subarray(offset+8,offset+8+size);break;}offset+=8+size+(size%2);}
  assert.ok(data?.length>1000,'nonempty PCM required');
  let power=0;for(let i=0;i+1<data.length;i+=2){const sample=data.readInt16LE(i)/32768;power+=sample*sample;}
  const rms=Math.sqrt(power/(data.length/2));assert.ok(rms>.001,'speech must not be silent');
  await writeFile('.local/voice-samples/'+agent+'.wav',audio);
  report.push({agent,elapsedMs:Date.now()-started,bytes:audio.length,rms:Number(rms.toFixed(4)),sha256:createHash('sha256').update(audio).digest('hex')});
}
await writeFile('.local/voice-verification.json',JSON.stringify(report,null,2));
console.log(JSON.stringify(report,null,2));
} finally { await closeLocalVoice(); }
