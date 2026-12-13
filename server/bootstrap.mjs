import express from 'express';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { loadAppConfig } from './config.mjs';
import { createCloudApp } from './cloud-app.mjs';
import { warmLocalVoice, closeLocalVoice } from './local-voice.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const config = loadAppConfig();
const port = Number(config.PORT || 4310);
if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 3000) throw new Error('Gebruik een geldige lokale poort; standaard is 4310.');
const app = createCloudApp({ config });
const server = createServer(app);
server.requestTimeout = 180000;
server.headersTimeout = 15000;
let vite;
app.use((_req, res, next) => {
  res.set('X-Content-Type-Options','nosniff');
  res.set('X-Frame-Options','DENY');
  res.set('Referrer-Policy','no-referrer');
  next();
});
if (process.argv.includes('--dev')) {
  const { createServer: createViteServer } = await import('vite');
  vite = await createViteServer({ root: ROOT, appType: 'custom', envPrefix: 'VTO_PUBLIC_', server: { middlewareMode: true, hmr: { server }, fs: { deny: ['**/.env*','**/.local/**','**/data/**','**/server/**','**/tests/**','**/voice-model/**','**/*.key','**/*.pem'] } } });
  app.use(vite.middlewares);
  app.get('/',async (_req,res)=>res.type('html').send(await vite.transformIndexHtml('/',await readFile(resolve(ROOT,'index.html'),'utf8'))));
} else {
  app.use(express.static(resolve(ROOT,'dist'),{dotfiles:'deny',index:'index.html',redirect:false}));
}
app.use((_req,res)=>res.status(404).json({error:'Deze pagina is niet gevonden.'}));
app.use((_error,_req,res,_next)=>res.status(500).json({error:'De aanvraag kon niet worden verwerkt.'}));
await new Promise((done,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',done);});
console.log('Company VTO: http://127.0.0.1:'+port+' (tokenlogin, Cosmos-opslag)');
if(config.VTO_LOCAL_VOICE==='true')void warmLocalVoice({config});
let closing=false;
async function close(){if(closing)return;closing=true;server.close();server.closeIdleConnections();await app.locals.close?.();await vite?.close();await closeLocalVoice();}
for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>{void close();});
