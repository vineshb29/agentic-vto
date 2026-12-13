import { readdirSync,readFileSync,existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
const values=[];
for(const path of ['.env','.env.local'])if(existsSync(path))for(const[key,value]of Object.entries(parseEnv(readFileSync(path,'utf8'))))if(/KEY|TOKEN|SECRET|PASSWORD|SAS/i.test(key)&&value.length>=8)values.push(value);
let checked=0;const failures=[];
function scan(path){for(const entry of readdirSync(path,{withFileTypes:true})){if(['node_modules','.git','.local','data','.vercel','voice-model','dist','__pycache__'].includes(entry.name))continue;const full=join(path,entry.name);if(entry.isDirectory())scan(full);else if(/\.(mjs|js|ts|tsx|css|md|json|yml|yaml|html|txt|py)$/.test(entry.name)){const body=readFileSync(full,'utf8');checked++;if(values.some(value=>body.includes(value)))failures.push(full);}}}
scan('.');
if(failures.length)throw new Error('Secret value found in source files: '+failures.join(', '));
console.log(JSON.stringify({checkedSourceFiles:checked,secretValuesFound:0}));
