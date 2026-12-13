import { chromium, expect as baseExpect } from '@playwright/test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { parseEnv } from 'node:util';
const expect=baseExpect.configure({timeout:15000});
const base='http://127.0.0.1:'+(parseEnv(readFileSync('.env','utf8')).PORT||4310);
await expect.poll(async()=>{try{return(await fetch(base+'/',{signal:AbortSignal.timeout(3000)})).status;}catch{return 0;}},{timeout:60000,intervals:[500,1000]}).toBe(200);
const audio=readFileSync('.local/voice-samples/chair.wav');
const duration=(audio.length-44)/audio.readUInt32LE(24)/2;
const spoken='Bewijsvoering verdient eerst aandacht. Daarna toetsen we de grensoverschrijdende gevolgen. Tot slot kiezen we een concrete vervolgstap voor het dossier.';
const split=spoken.indexOf('Daarna');
const topics=['Circulaire modellen','Grensoverschrijdende leveringen'].map((title,index)=>({id:'fixture-'+index,title,summary:'Geïsoleerde cinema-test, geen fiscaal advies.',category:'Btw',date:'2026-09-10T00:00:00Z',sourceUrl:'https://example.org/source-'+index,sourceLabel:'Testbron',questions:[],followUps:[],tags:[]}));
const cast=[['chair','Noor','Voorzitter'],['analyst','Daan','Fiscalist'],['challenger','Eva','Tegendenker'],['practitioner','Sam','Praktijk'],['analyst','Daan','Fiscalist'],['chair','Noor','Voorzitter']];
const session=topic=>({id:randomUUID(),title:topic.title,topic,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),status:'draft',runStatus:'idle',error:null,notes:'',turns:[],actions:[{id:randomUUID(),text:'Controleer de bron.',owner:'',dueDate:'',status:'open'}],synthesis:null,discussionQuestions:[]});
let agenda=null,startCount=0;const requests=[],queries=[],errors=[];
const browser=await chromium.launch({channel:'msedge',headless:true});
const context=await browser.newContext({viewport:{width:1280,height:720}});
const page=await context.newPage();page.on('pageerror',error=>errors.push(error.message));
try {
  await page.addInitScript(()=>{
    window.__cinemaSpeed=1;window.__cinemaStarts=[];
    const seen=new WeakSet(),original=HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play=function(){
      window.__cinemaAudio=this;this.playbackRate=window.__cinemaSpeed;
      if(!seen.has(this)){seen.add(this);this.addEventListener('playing',()=>requestAnimationFrame(()=>{const id=document.querySelector('.cinema-theatre')?.getAttribute('data-turn-id');if(id&&!window.__cinemaStarts.includes(id))window.__cinemaStarts.push(id);}));}
      return original.call(this);
    };
  });
  await page.route('**/api/**',async route=>{
    const req=route.request(),url=new URL(req.url()),path=url.pathname,method=req.method();
    const json=body=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(body)});
    if(path==='/api/health')return json({status:'ok',data:{configured:true,connected:true},ai:{configured:true,deployment:'isolated-test'},voice:{provider:'local',configured:true}});
    if(path==='/api/topics'){queries.push(Object.fromEntries(url.searchParams));return json({topics,categories:['Btw'],nextCursor:null});}
    if(path==='/api/sessions'&&method==='GET')return json({sessions:[]});
    if(path==='/api/agendas'&&method==='GET')return json({agendas:agenda?[agenda]:[]});
    if(path==='/api/agendas'&&method==='POST'){
      const body=req.postDataJSON();assert.equal(body.topicIds.length,2);const sessions=body.topicIds.map(id=>session(topics.find(topic=>topic.id===id)));
      agenda={id:randomUUID(),title:body.title,focus:'',createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),runStatus:'idle',currentIndex:0,sessionIds:sessions.map(s=>s.id),sessions,error:null};return json(agenda);
    }
    if(path.endsWith('/start')){
      startCount++;agenda.runStatus='completed';agenda.currentIndex=2;
      for(const s of agenda.sessions){s.runStatus='completed';s.turns=cast.map(([agent,name,role],index)=>({id:randomUUID(),agent,name,role,text:spoken,createdAt:new Date().toISOString(),citations:[{id:s.topic.id,title:'Testbron',url:s.topic.sourceUrl}],note:{kind:index===2?'question':index===5?'hypothesis':'insight',text:'Inzicht '+index+' bij '+s.title},diagram:{title:'Van bewijs naar actie',nodes:[{id:'a',label:'Bewijsvoering'},{id:'b',label:'Gevolgen'},{id:'c',label:'Actie'}],edges:[{from:'a',to:'b',label:'toets'},{from:'b',to:'c',label:'beslis'}]},visualCues:[{start:0,end:split,title:'Eerst het bewijs',nodeIds:['a'],edgeIndexes:[],kind:'claim'},{start:split,end:spoken.length,title:'Toets de gevolgen',nodeIds:['b'],edgeIndexes:[],kind:'challenge'}]}));s.synthesis={summary:'Geïsoleerde testsynthese.',agreements:['Punt'],disagreements:['Nuance'],openQuestions:['Vraag'],hypotheses:['Te toetsen']};}
      return json({started:true});
    }
    if(path.startsWith('/api/agendas/'))return json(agenda);
    if(path==='/api/voice'){const body=req.postDataJSON();requests.push(body);return route.fulfill({status:200,contentType:'audio/wav',headers:{'X-VTO-Timing':JSON.stringify([[0,duration*.5,0,split],[duration*.5,duration,split,spoken.length]])},body:audio});}
    if(path.startsWith('/api/sessions/')&&method==='PATCH'){
      const parts=path.split('/'),s=agenda.sessions.find(s=>s.id===parts[3]),body=req.postDataJSON();if(parts[4]==='actions')Object.assign(s.actions.find(a=>a.id===parts[5]),body);else Object.assign(s,body);return json(s);
    }
    return route.fulfill({status:404,contentType:'application/json',body:'{"error":"Unknown test route"}'});
  });
  await page.goto(base);await page.getByRole('button',{name:'Dag',exact:true}).click();await page.getByLabel('Datum van het VTO').fill('2026-09-10');
  await page.getByRole('checkbox',{name:/Circulaire modellen/}).check();await page.getByRole('checkbox',{name:/Grensoverschrijdende leveringen/}).check();
  await page.getByRole('button',{name:'Start VTO',exact:true}).click();
  await expect(page.getByText('Noor spreekt',{exact:true})).toBeVisible({timeout:25000});
  await expect(page.getByRole('region',{name:'Ondertiteling',exact:true})).toContainText('Bewijsvoering');
  await expect(page.locator('.figure-node.is-focused')).toContainText('Bewijsvoering');
  await expect.poll(()=>requests.filter(request=>request.priority==='prefetch').length).toBeGreaterThanOrEqual(1);
  await page.getByRole('button',{name:'Pauzeer',exact:true}).click();
  const pausedCue=await page.locator('.discussion-figure').getAttribute('data-cue-start');
  await expect(page.locator('.discussion-figure')).toHaveAttribute('data-playing','false');
  await expect(page.getByText('Noor spreekt',{exact:true})).toHaveCount(0);
  await page.getByRole('button',{name:'Verder',exact:true}).click();
  await page.evaluate(()=>{window.__cinemaAudio.currentTime=window.__cinemaAudio.duration*.72;});
  await expect(page.locator('.figure-node.is-focused')).toContainText('Gevolgen');
  assert.notEqual(await page.locator('.discussion-figure').getAttribute('data-cue-start'),pausedCue);
  await page.getByRole('button',{name:'Pauzeer',exact:true}).click();
  const viewportChecks=[];
  for(const [width,height] of [[1280,720],[1440,900],[390,844],[844,390]]){
    await page.setViewportSize({width,height});
    await expect(page.getByRole('button',{name:'Verder',exact:true})).toBeVisible();
    const sizes=await page.evaluate(()=>{
      const box=selector=>{const r=document.querySelector(selector).getBoundingClientRect();return{x:r.x,y:r.y,width:r.width,height:r.height,bottom:r.bottom,right:r.right};};
      return{innerWidth,innerHeight,scrollWidth:document.documentElement.scrollWidth,scrollHeight:document.documentElement.scrollHeight,subtitle:box('.cinema-subtitles'),controls:box('.cinema-player'),cast:box('.cinema-cast'),visual:box('.cinema-visual')};
    });
    assert.ok(sizes.scrollHeight<=height+1,'no document overflow '+width+'x'+height+': '+sizes.scrollHeight);
    assert.ok(sizes.scrollWidth<=width+1,'no horizontal overflow');
    assert.ok(sizes.subtitle.bottom<=height&&sizes.controls.bottom<=height+1,'captions and controls fit');
    assert.ok(sizes.cast.height>65&&sizes.visual.height>70,'visual content must remain visible');
    if(width>1000)assert.ok(sizes.visual.width>sizes.cast.width,'right visual larger than table');
    viewportChecks.push({width,height,subtitleBottom:Math.round(sizes.subtitle.bottom),controlsBottom:Math.round(sizes.controls.bottom)});
  }
  await page.setViewportSize({width:1280,height:720});
  await page.getByRole('button',{name:'Verslag',exact:true}).click();await expect(page.getByRole('dialog',{name:'Gesprek & verslag',exact:true})).toBeVisible();
  await page.getByRole('tab',{name:'Notities',exact:true}).click();await page.getByLabel('Notities bij dit overleg').fill('Browsertest: opgeslagen notitie.');
  await page.getByRole('tab',{name:'Review & export',exact:true}).click();await expect(page.getByRole('button',{name:'Exporteer concept',exact:true})).toBeDisabled();
  await page.getByRole('tab',{name:'Notities',exact:true}).click();await page.getByRole('button',{name:'Notities opslaan',exact:true}).click();await expect(page.getByText('Notities opgeslagen',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Venster sluiten',exact:true}).click();await expect(page.getByRole('button',{name:'Verslag',exact:true})).toBeFocused();
  await page.getByRole('button',{name:'Inzichten',exact:true}).click();await expect(page.getByRole('dialog',{name:'Inzichten uit het gesprek',exact:true})).toContainText('Inzicht 0');await page.keyboard.press('Escape');
  await page.emulateMedia({reducedMotion:'reduce'});await expect(page.getByRole('button',{name:'▷ Animatie aan',exact:true})).toBeVisible();
  await page.evaluate(()=>{window.__cinemaSpeed=8;});await page.getByRole('button',{name:'Verder',exact:true}).click();
  await expect(page.getByText('VTO beluisterd',{exact:true})).toBeVisible({timeout:90000});
  const played=await page.evaluate(()=>window.__cinemaStarts);assert.deepEqual(played,agenda.sessions.flatMap(s=>s.turns.map(t=>t.id)));
  assert.equal(startCount,1);assert.ok(queries.some(q=>q.from==='2026-09-10'&&q.to==='2026-09-10'));assert.deepEqual(errors,[]);
  mkdirSync('.local',{recursive:true});await page.screenshot({path:'.local/cinema-fixture.png'});
  const result={fixtureOnly:true,viewportChecks,orderedSpokenTurns:played.length,prefetchRequests:requests.filter(r=>r.priority==='prefetch').length,semanticVisualChange:true,phraseTiming:true,pauseFreezes:true,dialogFocusReturn:true,notesSaved:true,unsavedExportBlocked:true,reducedMotion:true,pageErrors:0};
  writeFileSync('.local/cinema-e2e-report.json',JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));
} finally {await context.close();await browser.close();}
