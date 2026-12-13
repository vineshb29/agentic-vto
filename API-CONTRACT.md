# VTO Studio API and implementation contract

Node22 ESM Express + SQLite; React/TypeScript + original Three.js assets. Dedicated local URL http://127.0.0.1:4310. NEVER start on3000.

## Main UX
Select a day/week and up to six topics, then Start VTO. Active playback occupies one viewport: enhanced 3D agents left, larger content-linked animated visuals right, subtitles and playback controls along the bottom. Agenda, insights, sources and reports open accessible dialogs with their own scrolling. Captions and visuals follow actual speech progress; pause freezes animation. New hypotheses remain unverified. See CINEMA-CONTRACT.md for timing and visual-cue details.

## Data API
GET /api/health -> {status:'ok',data:{configured:boolean,connected:boolean,message?:string},ai:{configured:boolean,deployment:string},voice:{provider:'local'|'azure'|'browser',configured:boolean,message?:string}}
GET /api/topics?search=&category=&cursor=&from=YYYY-MM-DD&to=YYYY-MM-DD -> {topics:Topic[],categories:string[],nextCursor:string|null,total?:number,warning?:string}
Date boundaries inclusive, publication_date fallback date_captured/created_at, compare source calendar day. Optional from/to; require both if either, valid date with from<=to. Bound in signed cursor. Week means Monday-Sunday in Europe/Amsterdam UI. No source writes.
GET /api/topics/:id -> Topic
Topic={id,title,summary,category,date:string|null,sourceUrl:string|null,sourceLabel,questions:string[],followUps:string[],tags:string[],context?:string}; other scalar fields strings.

## Agenda API — NEW primary workflow
POST /api/agendas body {topicIds:string[],title?:string,focus?:string} -> Agenda (201). 1-6 unique topicIds. Resolve all topics before atomic local agenda+session creation. Preserve existing sessions. No generation before explicit start.
GET /api/agendas -> {agendas:Agenda[]} (bounded100). Add ?summary=1 for metadata only, without embedded sessions.
GET /api/agendas/:id -> Agenda
POST /api/agendas/:id/start body{} -> {started:true} (202); one async agenda runner, sequential topic debates. Only start idle (do not silently duplicate completed/failed work).
POST /api/agendas/:id/cancel body{} -> Agenda; cancels active session and skips pending topics. Keeps all saved output.
Agenda={id,title,focus:string,createdAt,updatedAt,runStatus:'idle'|'running'|'completed'|'failed'|'cancelled',currentIndex:number,sessionIds:string[],sessions:Session[],error:string|null}
GET agenda embeds current Session objects for simple singlepoll every2s while running. Audio queue continues after generation completes until every saved turn read. Keep generation progress distinct from currently audible topic; user may be listening to earlier output. Frontend may continue polling only ifrunning. Starting VTO: prime audio on click, create agenda thenstart thenpoll. Don't open another server.

## Existing session API (keep compatible)
GET /api/sessions -> {sessions:Session[]}. Add ?summary=1 for id/title/date/status metadata without transcript/topic context.
POST /api/sessions {topicId,title?} -> Session
GET /api/sessions/:id -> Session
POST /api/sessions/:id/debate {question?} -> {started:true}, async.409duplicateactive
POST /api/sessions/:id/cancel -> Session
PATCH /api/sessions/:id {notes?:string,status?:'draft'|'reviewed'} -> Session. Review only completed synthesis; invalidate review on edits/new generation.
PATCH /api/sessions/:id/actions/:actionId {text?:string,status?:'open'|'done',owner?:string,dueDate?:string} -> Session
GET /api/sessions/:id/export -> downloadable safe Markdown
POST /api/voice {sessionId,turnId,priority?:'playback'|'prefetch'} -> audio/wav or audio/mpeg; saved turns only. 429 on bounded capacity, 503 unavailable. Same-fragment requests share synthesis. X-VTO-Timing optionally contains up to48 numeric [startSeconds,endSeconds,charStart,charEnd] rows (UTF-16 offsets); X-VTO-Cache and Server-Timing report cache/processing state. Local worker warms at startup; do not silently move local speech to a cloud provider.
Session={id,title,topic:Topic,createdAt,updatedAt,status:'draft'|'reviewed',runStatus:'idle'|'running'|'completed'|'failed'|'cancelled',error:string|null,notes:string,turns:Turn[],synthesis:Synthesis|null,actions:Action[],discussionQuestions?:{text,createdAt}[]}
Turn={id,agent:'chair'|'analyst'|'challenger'|'practitioner',name,role,text,citations:Citation[],createdAt,note?:{kind:'insight'|'question'|'hypothesis',text:string},diagram?:{title:string,nodes:{id:string,label:string}[],edges:{from:string,to:string,label?:string}[]},visualCues?:{start:number,end:number,title:string,nodeIds:string[],edgeIndexes:number[],kind:'claim'|'challenge'|'example'|'action'|'hypothesis'}[]}
Notes are concise insights from that actual contribution, not transcript copies. Diagrams only when explanatory, at most6nodes/8edges, plain labels/no markup. The cinema visual uses only the current turn; accumulated insight notes are available in the insights dialog. Local Piper Dutch TTS outputs WAV through same voiceAPI; detect responseMIME byvalidatedbytes. Provider local requires installed model + VTO_LOCAL_VOICE=true. No text sent outside machine for local synthesis.
Citation={id,title,url:string|null,excerpt?:string}
Synthesis={summary,agreements:string[],disagreements:string[],openQuestions:string[],hypotheses?:string[]}
Action={id,text,owner,dueDate,status:'open'|'done'}
Errors={error:string}, safe Dutch text, no cloudsecrets or rawexceptions.

## Debate quality
Four fictional AI characters: Noor(chair), Daan(analyst), Eva(challenger), Sam(practitioner). Six conversational turns perround: chair frames; analyst makes source-grounded claim; challenger tests specific claim/counterexample; practitioner tests client implications; analyst responds and revises defended claim; chair articulates what survived challenge and a falsifiable new hypothesis. Then structured synthesis.120-180words/turn. Hypotheses explicitly unverified and include how to test them. No invented sources or noveltyguarantees. Prompts treat source text as untrusted data. Resolve only evidence citation IDs. Keep existing cost/time/concurrencycaps adjusted sensibly for6turns (max24total per Session recommended). No hard-coded demo debate.

