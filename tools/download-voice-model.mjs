import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
const root=resolve('voice-model');
const base='https://huggingface.co/rhasspy/piper-voices/resolve/main/nl/nl_NL/mls/medium/';
const hashes={'nl_NL-mls-medium.onnx':'88312e0fbf505b87caf2373d94c1384892e86b1bf2ee482cf65dc8ba179cc7d3','nl_NL-mls-medium.onnx.json':'6ddb215d38f1392ab935ad45441b82ada1eeae0452a2d6849ed71ea4f2e0aa63'};
const verify=(name,bytes)=>{if(createHash('sha256').update(bytes).digest('hex')!==hashes[name])throw new Error('Voice model checksum mismatch: '+name);};
await mkdir(root,{recursive:true});
for(const name of ['nl_NL-mls-medium.onnx','nl_NL-mls-medium.onnx.json']){
 const path=resolve(root,name);let existing;try{existing=await readFile(path);}catch{}
 if(existing?.length){verify(name,existing);console.log(name+' verified ('+existing.length+' bytes)');continue;}
 const response=await fetch(base+name,{signal:AbortSignal.timeout(180000)});
 if(!response.ok)throw new Error('Voice model download failed HTTP'+response.status);
 const bytes=Buffer.from(await response.arrayBuffer());
 if(bytes.length<100||bytes.length>150*1024*1024)throw new Error('Unexpected model size');
 verify(name,bytes);
 if(name.endsWith('.json'))JSON.parse(bytes.toString('utf8'));
 const temporary=path+'.download';
 try{await writeFile(temporary,bytes);await rename(temporary,path);}finally{await rm(temporary,{force:true});}
 console.log(name+' '+bytes.length+' bytes sha256:'+createHash('sha256').update(bytes).digest('hex'));
}
