import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeVercelRoute } from '../api/index.mjs';
test('Vercel route capture is removed without losing API filters',()=>{const req={url:'/api/topics?path=topics&category=Btw&search=belasting',query:{path:'topics',category:'Btw',search:'belasting'}};normalizeVercelRoute(req);assert.equal(req.url,'/api/topics?category=Btw&search=belasting');assert.deepEqual(req.query,{category:'Btw',search:'belasting'});});
test('nested route captures work and original caller filters remain intact',()=>{const req={url:'/api/auth/session?path=auth%2Fsession',query:{path:['auth','session']}};normalizeVercelRoute(req);assert.equal(req.url,'/api/auth/session');assert.deepEqual(req.query,{});const history={url:'/api/agendas?summary=1',query:{path:'agendas',summary:'1'}};normalizeVercelRoute(history);assert.deepEqual(history.query,{summary:'1'});});
test('unrelated and ambiguous path query fields are not discarded',()=>{const req={url:'/api/topics?path=other&path=topics',query:{path:'other'}};normalizeVercelRoute(req);assert.equal(req.url,'/api/topics?path=other&path=topics');assert.deepEqual(req.query,{path:'other'});});
