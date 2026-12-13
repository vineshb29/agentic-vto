import { chromium, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { parseEnv } from 'node:util';
const base='http://127.0.0.1:'+(parseEnv(readFileSync('.env','utf8')).PORT||4310);
const make=(id,extra={})=>({id,title:'Consultatie circulaire economie',summary:'Een testonderwerp.',category:'Internationaal',date:'2026-09-10T00:00:00Z',sourceUrl:'https://example.org/article',sourceLabel:'Testbron',questions:[],followUps:[],tags:[],...extra});
const a=make('a'),b=make('b',{category:'Btw',context:'De beschikbare technische analyse.'});
const c=make('c',{title:'Belastingdienst',sourceUrl:'https://example.org/document?id=1'}),d=make('d',{title:'Belastingdienst',sourceUrl:'https://example.org/document?id=2'});
const filtered=make('filtered',{category:'Btw',sourceUrl:'https://example.org/article?utm_source=mail'});
let agenda,submitted;const requests=[];
const browser=await chromium.launch({channel:'msedge',headless:true});const context=await browser.newContext({viewport:{width:1280,height:720}});const page=await context.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));
try{
 await page.route('**/api/**',async route=>{
  const req=route.request(),url=new URL(req.url()),path=url.pathname;
  const json=body=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(body)});
  if(path==='/api/health')return json({status:'ok',data:{configured:true,connected:true},ai:{configured:true,deployment:'fixture'},voice:{provider:'browser',configured:false}});
  if(path==='/api/topics'){
   requests.push(Object.fromEntries(url.searchParams));
   let topics,nextCursor=null;
   if(url.searchParams.get('category'))topics=[filtered,make('filtered-copy',{category:'Btw'})];
   else if(url.searchParams.get('cursor')==='page-2'){topics=[make('a-copy'),make('b-copy',{category:'Btw'})];nextCursor='page-3';}
   else if(url.searchParams.get('cursor')==='page-3')topics=[c,make('new',{title:'Een nieuw onderwerp',sourceUrl:'https://example.org/new'})];
   else{topics=[a,b,c,d];nextCursor='page-2';}
   return json({topics,categories:['Btw','Internationaal'],nextCursor,total:99});
  }
  if(path==='/api/sessions')return json({sessions:[]});
  if(path==='/api/agendas'&&req.method()==='GET')return json({agendas:agenda?[agenda]:[]});
  if(path==='/api/agendas'&&req.method()==='POST'){
   submitted=req.postDataJSON();assert.deepEqual(submitted.topicIds,['filtered']);const id=randomUUID();const session={id:randomUUID(),title:filtered.title,topic:filtered,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),status:'draft',runStatus:'idle',error:null,notes:'',turns:[],synthesis:null,actions:[]};
   agenda={id,title:'Testselectie',focus:'',createdAt:session.createdAt,updatedAt:session.updatedAt,runStatus:'idle',currentIndex:0,sessionIds:[session.id],sessions:[session],error:null};return json(agenda);
  }
  if(path.endsWith('/start')){agenda.runStatus='completed';return json({started:true});}
  if(path.startsWith('/api/agendas/'))return json(agenda);
  return route.fulfill({status:404,body:'Not a test route'});
 });
 await page.goto(base);await expect(page.getByRole('heading',{name:'Vaktechnisch overleg',exact:true})).toBeVisible();
 await expect(page.getByRole('checkbox')).toHaveCount(3);
 await expect(page.getByRole('checkbox',{name:/Consultatie circulaire economie/})).toHaveCount(1);
 await expect(page.getByRole('checkbox',{name:/Belastingdienst/})).toHaveCount(2);
 await expect(page.getByText('3 onderwerpen',{exact:true})).toBeVisible();
 await page.getByRole('checkbox',{name:/Consultatie circulaire economie/}).check();
 await page.getByRole('button',{name:'Meer onderwerpen',exact:true}).click();
 await expect.poll(()=>requests.some(r=>r.cursor==='page-2')).toBe(true);
 await expect(page.getByRole('button',{name:'Meer onderwerpen',exact:true})).toBeEnabled();
 await expect(page.getByRole('checkbox')).toHaveCount(3);
 await page.getByRole('button',{name:'Meer onderwerpen',exact:true}).click();
 await expect(page.getByRole('checkbox')).toHaveCount(4);
 await expect(page.getByRole('checkbox',{name:/Consultatie circulaire economie/})).toBeChecked();
 await page.getByRole('combobox',{name:'Categorie',exact:true}).selectOption('Btw');
 await expect(page.getByRole('checkbox')).toHaveCount(1);
 const checkbox=page.getByRole('checkbox',{name:/Consultatie circulaire economie/});await expect(checkbox).toBeChecked();
 await checkbox.uncheck();await expect(page.getByRole('button',{name:'Start VTO',exact:true})).toBeDisabled();
 await checkbox.check();await page.getByRole('combobox',{name:'Categorie',exact:true}).selectOption('');
 await expect(page.getByRole('checkbox')).toHaveCount(3);await expect(page.getByRole('checkbox',{name:/Consultatie circulaire economie/})).toBeChecked();
 await expect(page.getByText('1 onderwerp geselecteerd',{exact:true})).toBeVisible();
 await page.getByRole('button',{name:'Start VTO',exact:true}).click();
 await expect.poll(()=>submitted?.topicIds.length).toBe(1);
 assert.deepEqual(errors,[]);console.log(JSON.stringify({fixtureOnly:true,duplicateRowsMerged:true,distinctSameTitleDocumentsPreserved:true,duplicateOnlyPageHandled:true,selectionSurvivesCategoryChanges:true,uniqueSubmittedTopicIds:submitted.topicIds,pageErrors:0},null,2));
}finally{await context.close();await browser.close();}
