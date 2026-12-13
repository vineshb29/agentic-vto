import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalSourceUrl, groupTopics, topicKey } from '../src/topicIdentity.ts';
const topic=(id,extra={})=>({id,title:'Consultatie circulaire economie',summary:'Bronsamenvatting',category:'Btw',date:'2026-09-10T00:00:00Z',sourceUrl:'https://example.org/article',sourceLabel:'Bron',questions:[],followUps:[],tags:[],...extra});

test('groups duplicate source records across IDs and categories without losing source metadata',()=>{
 const first=topic('a',{category:'Internationaal'}),detailed=topic('b',{context:'Beschikbare technische analyse',questions:['Wat volgt?']});
 const originals=structuredClone([first,detailed]);const groups=groupTopics([first,detailed]);
 assert.equal(groups.length,1);assert.equal(groups[0].topic,detailed);assert.deepEqual(groups[0].categories,['Internationaal','Btw']);
 assert.equal(topicKey(first),topicKey(detailed));assert.deepEqual([first,detailed],originals);
});
test('normalizes harmless source tracking and title whitespace while preserving document parameters',()=>{
 const a=topic('a',{title:'  CONSULTATIE  circulaire economie  ',sourceUrl:'https://EXAMPLE.org/article/?utm_source=mail&doc=42&year=2026#section:~:text=highlight'});
 const b=topic('b',{sourceUrl:'https://example.org/article?year=2026&doc=42#section'});
 assert.equal(topicKey(a),topicKey(b));assert.equal(groupTopics([a,b]).length,1);
 assert.notEqual(topicKey(a),topicKey(topic('c',{sourceUrl:'https://example.org/article?year=2026&doc=43#section'})));
 assert.equal(canonicalSourceUrl('https://example.org/article?gclid=x'), 'https://example.org/article');
});
test('does not collapse different documents just because their generic titles match',()=>{
 const a=topic('a',{title:'Belastingdienst',sourceUrl:'https://example.org/document?id=1'});
 const b=topic('b',{title:'Belastingdienst',sourceUrl:'https://example.org/document?id=2'});
 const c=topic('c',{title:'Een andere bespreekvraag',sourceUrl:a.sourceUrl});
 const groups=groupTopics([a,b,c]);assert.equal(groups.length,3);
 assert.equal(groups[0].detail,a.sourceUrl);assert.equal(groups[1].detail,b.sourceUrl);
 const withSummaries=groupTopics([{...a,summary:"Document 100-1"},{...b,summary:"Document 100-2"}]);
 assert.equal(withSummaries[0].detail,"Document 100-1");assert.equal(withSummaries[1].detail,"Document 100-2");
 assert.notEqual(topicKey(topic('x',{sourceUrl:'https://example.org/law#article-1'})),topicKey(topic('y',{sourceUrl:'https://example.org/law#article-2'})));
});
test('missing or unsafe source URLs fall back to record IDs instead of guessing identity',()=>{
 for(const sourceUrl of [null,'javascript:alert(1)','not a URL','https://user:password@example.org/article']){
   assert.equal(groupTopics([topic('a',{sourceUrl}),topic('b',{sourceUrl})]).length,2);
   assert.equal(canonicalSourceUrl(sourceUrl),null);
 }
 assert.equal(groupTopics([topic('a',{sourceUrl:null}),topic('a',{sourceUrl:null})]).length,1);
});
test('duplicate-only pages preserve stable order, identity and one selectable record',()=>{
 const a=topic('a'),b=topic('b',{title:'Tweede onderwerp',sourceUrl:'https://example.org/second'});
 const selected=new Map([[topicKey(a),a]]);
 const groups=groupTopics([a,b,topic('a-copy',{context:'Meer broncontext'}),topic('b-copy',{title:b.title,sourceUrl:b.sourceUrl})]);
 assert.deepEqual(groups.map(g=>g.key),[topicKey(a),topicKey(b)]);assert.equal(groups.length,2);
 assert.ok(selected.has(topicKey(groups[0].topic)));assert.equal(selected.size,1);
 selected.delete(topicKey(topic('filtered-copy',{category:'Andere categorie'})));assert.equal(selected.size,0);
});
