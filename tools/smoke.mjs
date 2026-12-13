import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseEnv } from 'node:util';

const base = 'http://127.0.0.1:' + (parseEnv(readFileSync('.env', 'utf8')).PORT || '3000');
async function request(path, init = {}) {
  const response = await fetch(base + path, { ...init, signal: AbortSignal.timeout(45000) });
  assert.ok(response.ok, path.split('?')[0] + ' returned HTTP ' + response.status);
  return response;
}
const health = await (await request('/api/health')).json();
assert.equal(health.data.connected, true);
const first = await (await request('/api/topics')).json();
assert.ok(first.topics.length > 0);
assert.ok(first.categories.length > 0);
let secondCount = 0;
if (first.nextCursor) {
  const second = await (await request('/api/topics?' + new URLSearchParams({ cursor: first.nextCursor }))).json();
  assert.ok(second.topics.length > 0);
  assert.ok(second.topics.every(item => !first.topics.some(previous => previous.id === item.id)));
  secondCount = second.topics.length;
}
const topic = await (await request('/api/topics/' + encodeURIComponent(first.topics[0].id))).json();
assert.equal(topic.id, first.topics[0].id);
const filtered = await (await request('/api/topics?' + new URLSearchParams({category:topic.category}))).json();
assert.ok(filtered.topics.length > 0);
assert.ok(filtered.topics.every(item => item.category === topic.category));
for (const path of ['/.env', '/data/vto.sqlite', '/server/index.mjs']) {
  const response = await fetch(base + path);
  assert.ok(response.status === 403 || response.status === 404, 'private path must be denied');
}
const foreign = await fetch(base + '/api/sessions', { method: 'POST', headers: {'content-type':'application/json',origin:'https://example.org'}, body:'{}' });
assert.equal(foreign.status, 403);
const config = parseEnv(readFileSync('.env', 'utf8'));
const secrets = Object.entries(config).filter(([key,value]) => /KEY|TOKEN|SECRET/.test(key) && value.length > 10).map(([,value])=>value);
let bundles = 0;
function inspect(directory) {
  for (const entry of readdirSync(directory,{withFileTypes:true})) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) inspect(path);
    else {const content=readFileSync(path).toString('utf8'); assert.ok(secrets.every(secret=>!content.includes(secret)), 'provider secret must never appear in dist'); bundles++;}
  }
}
inspect('dist');
console.log(JSON.stringify({health:'connected',firstPage:first.topics.length,secondPage:secondCount,categories:first.categories.length,topicDetail:'ok',categoryFilter:'ok',privatePaths:'blocked',foreignOrigin:'blocked',bundleSecrets:'absent',bundles,voice:health.voice.provider},null,2));
