import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, BookOpen, Check, FileText, Headphones, Lightbulb, List, LoaderCircle, Maximize, Minimize, Pause, Play, Square, Volume2 } from 'lucide-react';
import { DebateStage } from '../stage/DebateStage';
import { DiscussionFigure } from '../stage/DiscussionFigure';
import { api, errorText, isAbort } from './api';
import { Avatar, ErrorNotice, Loading, SourceLink, Sources } from './components';
import { NotesEditor, ReviewPanel, SessionActions } from './editors';
import { primeDutchSpeech, useVoice } from './useVoice';
import Dialog from './Dialog';
import { useAgendaAdvance } from './useAgendaAdvance';
import type { Agenda, Citation, Health, Session, Turn } from './types';

type Entry = { session: Session; turn: Turn; topicIndex: number; key: string };
type CinemaPanel = 'agenda' | 'insights' | 'report' | 'sources' | 'status';
export function AgendaTheatre({ id, health, autoPlay, onSaved, notice = '' }: { id: string; health: Health | null; autoPlay: boolean; onSaved: (a: Agenda) => void; notice?: string }) {
  const [agenda, setAgenda] = useState<Agenda | null>(null); const [error, setError] = useState(''); const [retry, setRetry] = useState(0); const [busy, setBusy] = useState(false);
  const [enabled, setEnabled] = useState(autoPlay); const [queueBusy, setQueueBusy] = useState(false); const queueLock = useRef(false);
  const [readKeys, setReadKeys] = useState<Set<string>>(new Set()); const [currentKey, setCurrentKey] = useState('');
  const [detailsSessionId, setDetailsSessionId] = useState(''); const [panel, setPanel] = useState<CinemaPanel | null>(null);
  const [reportDirty, setReportDirty] = useState(false); const [fullscreen, setFullscreen] = useState(false);
  const notesList = useRef<HTMLOListElement | null>(null); const followNotes = useRef(true);
  const voice = useVoice(id, !!(health?.voice.provider !== 'browser' && health?.voice.configured), health?.voice.provider === 'cloud' ? 'cloud' : health?.voice.provider === 'local' ? 'local' : 'azure');
  const latestAgenda = useRef<Agenda | null>(null);
  const [controlError, setControlError] = useState('');
  const saved = useCallback((next: Agenda) => {
    const previous = latestAgenda.current;
    if (previous && (next.updatedAt < previous.updatedAt || (['completed', 'cancelled', 'failed'].includes(previous.runStatus) && next.runStatus === 'running'))) return;
    const merged = previous ? { ...next, sessions: next.sessions.map(session => { const old = previous.sessions.find(item => item.id === session.id); return old && (old.updatedAt > session.updatedAt || old.turns.length > session.turns.length) ? old : session; }) } : next;
    latestAgenda.current = merged; setAgenda(merged); onSaved(merged);
  }, [onSaved]);
  const advancement = useAgendaAdvance(id, agenda?.runStatus === 'running', health?.execution === 'request-driven', saved);
  useEffect(() => { const controller = new AbortController(); setError(''); api<Agenda>('/agendas/' + encodeURIComponent(id), { signal: controller.signal }).then(saved).catch(e => { if (!isAbort(e)) setError(errorText(e)); }); return () => controller.abort(); }, [id, retry, saved]);
  useEffect(() => {
    if (agenda?.runStatus !== 'running') return;
    const controller = new AbortController(); let timer: number;
    const poll = async () => { try { const next = await api<Agenda>('/agendas/' + encodeURIComponent(id), { signal: controller.signal }); if (controller.signal.aborted) return; saved(next); setError(''); if (next.runStatus !== 'running') return; } catch(e) { if (isAbort(e)) return; setError('Verbinding onderbroken. Het VTO wordt opnieuw opgehaald.'); } if (!controller.signal.aborted) timer = window.setTimeout(() => void poll(), 2000); };
    timer = window.setTimeout(() => void poll(), 2000); return () => { controller.abort(); window.clearTimeout(timer); };
  }, [id, agenda?.runStatus, saved]);
  useEffect(() => { const change = () => setFullscreen(!!document.fullscreenElement); document.addEventListener('fullscreenchange', change); return () => document.removeEventListener('fullscreenchange', change); }, []);
  const entries = useMemo<Entry[]>(() => agenda?.sessions.flatMap((session, topicIndex) => session.turns.map(turn => ({ session, turn, topicIndex, key: session.id + '/' + turn.id }))) || [], [agenda?.sessions]);
  useEffect(() => {
    if (!health || !enabled || queueLock.current || voice.playingId || queueBusy) return;
    const next = entries.find(entry => !readKeys.has(entry.key)); if (!next) return;
    queueLock.current = true; setQueueBusy(true); setCurrentKey(next.key);
    void voice.play(next.turn, next.session.id).then(ok => { if (ok) setReadKeys(old => new Set([...old, next.key])); else setEnabled(false); }).finally(() => { queueLock.current = false; setQueueBusy(false); });
  }, [health, enabled, entries, readKeys, voice.play, voice.playingId, queueBusy]);
  useEffect(() => {
    if (!voice.playingId) return;
    const index = entries.findIndex(entry => entry.turn.id === voice.playingId);
    if (index < 0) return;
    for (const next of entries.slice(index + 1, index + 3)) void voice.prepare(next.turn, next.session.id);
  }, [entries, voice.playingId, voice.prepare]);
  const current = entries.find(entry => entry.key === currentKey);
  const displayedSession = current?.session || agenda?.sessions[0];
  const displayedTurn = current?.turn;
  const subtitle = voice.caption;
  const activeSpeaker = entries.find(entry => entry.turn.id === voice.audibleId)?.turn.agent || null;
  const readingDone = entries.length > 0 && entries.every(entry => readKeys.has(entry.key));
  const running = agenda?.runStatus === 'running';
  const thinkingSession = agenda?.sessions[agenda.currentIndex]; const sequence = ['chair','analyst','challenger','practitioner','analyst','chair'] as const;
  const thinkingAgent = running && thinkingSession && thinkingSession.turns.length < 6 ? sequence[thinkingSession.turns.length] : null;
  const sources = displayedSession ? sessionSources(displayedSession) : [];
  function pause() { setEnabled(false); if (voice.playingId && !voice.audibleId && !voice.paused) voice.stop(); else voice.pause(); }
  function resume() { if (readingDone && !running) { setReadKeys(new Set()); setCurrentKey(''); } if (voice.paused) void voice.resume(); setEnabled(true); }
  async function stop() { setEnabled(false); voice.stop(); advancement.stop(); if (!agenda || agenda.runStatus !== 'running') return; setBusy(true); setControlError(''); try { saved(await api<Agenda>('/agendas/' + encodeURIComponent(id) + '/cancel', { method: 'POST', body: '{}' })); } catch(e) { setControlError('Stoppen is niet bevestigd. Probeer opnieuw. ' + errorText(e)); } finally { setBusy(false); } }
  async function startIdle() { primeDutchSpeech(); setBusy(true); setError(''); try { await api('/agendas/' + encodeURIComponent(id) + '/start', { method: 'POST', body: '{}' }); if (agenda) saved({ ...agenda, runStatus: 'running' }); setEnabled(true); } catch(e) { setError(errorText(e)); } finally { setBusy(false); } }
  async function toggleFullscreen() { try { if (document.fullscreenElement) await document.exitFullscreen(); else if (document.fullscreenEnabled) await document.documentElement.requestFullscreen(); else throw new Error('Deze browser ondersteunt geen volledig scherm.'); } catch(e) { setError(errorText(e)); setPanel('status'); } }
  function updateSession(session: Session) { const current = latestAgenda.current; if (!current) return; saved({ ...current, sessions: current.sessions.map(s => s.id === session.id ? session : s) }); }
  const detailsSession = agenda?.sessions.find(s => s.id === detailsSessionId) || displayedSession;
  const visibleEntries = current && (enabled || voice.playingId) ? entries.slice(0, entries.findIndex(entry => entry.key === current.key) + 1) : entries;
  const liveNotes = visibleEntries.filter(entry => entry.turn.note); const latestNoteKey = liveNotes.at(-1)?.key;
  useEffect(() => { if (panel === 'insights' && notesList.current && followNotes.current) notesList.current.scrollTop = notesList.current.scrollHeight; }, [latestNoteKey, liveNotes.length, panel]);
  function openPanel(next: CinemaPanel) { if (next === 'report') { setDetailsSessionId(displayedSession?.id || ''); setReportDirty(false); } setPanel(next); }
  const canLeaveReport = () => !reportDirty || window.confirm('Je hebt niet-opgeslagen wijzigingen. Toch sluiten?');
  const statusMessage = voice.message || controlError || advancement.error || error || agenda?.error || notice;
  const panelTitle = panel === 'agenda' ? 'Agenda' : panel === 'insights' ? 'Inzichten uit het gesprek' : panel === 'report' ? 'Gesprek & verslag' : panel === 'sources' ? 'Bronnen' : 'Afspelen & verbinding';
  if (!agenda) return <section className="cinema-loading">{error ? <ErrorNotice retry={() => setRetry(n => n + 1)}>{error}</ErrorNotice> : <Loading text="VTO openen…"/>}</section>;
  const audioStatus = voice.audibleId ? voice.provider : voice.paused ? 'Gepauzeerd' : enabled && (running || !readingDone) ? voice.playingId ? 'Stem voorbereiden…' : 'Volgende bijdrage wordt voorbereid…' : readingDone && !running ? 'VTO beluisterd' : voice.availability;
  return <section className="cinema-theatre" aria-label="VTO-bioscoop" data-turn-id={displayedTurn?.id}>
    <header className="cinema-topic"><div><span className="cinema-eyebrow">Onderwerp {(current?.topicIndex || 0) + 1} / {agenda.sessions.length}</span><h1 title={displayedSession?.title || agenda.title}>{displayedSession?.title || agenda.title}</h1></div><span className="cinema-generation" role="status">{running ? <><LoaderCircle size={12} className="spin"/>Voorbereiden {Math.min(agenda.currentIndex + 1, agenda.sessions.length)}/{agenda.sessions.length}</> : agenda.runStatus === 'completed' ? <><Check size={13}/>Voorbereid</> : agenda.runStatus === 'failed' ? 'Onderbroken' : agenda.runStatus === 'cancelled' ? 'Gestopt' : 'Startklaar'}</span></header>
    <div className="cinema-screen"><div className="cinema-cast"><DebateStage cinema compact playbackPaused={voice.paused} running={!!running} activeAgent={activeSpeaker} thinkingAgent={thinkingAgent} turnCount={entries.length} reviewed={agenda.sessions.every(s => s.status === 'reviewed')} sourceCount={sources.length}/></div><div className="cinema-visual" aria-label="Visualisatie bij de gesproken passage"><DiscussionFigure cinema diagram={displayedTurn?.diagram} cues={displayedTurn?.visualCues} charIndex={voice.charIndex} playing={!!voice.audibleId} caption={subtitle} note={displayedTurn?.note}/></div></div>
    <section className={'cinema-subtitles' + (subtitle ? ' has-caption' : '')} role="region" aria-label="Ondertiteling"><span className="subtitle-speaker">{subtitle && displayedTurn ? displayedTurn.name + ' · ' + displayedTurn.role : 'Company VTO'}</span><p>{subtitle || (statusMessage ? 'Afspelen onderbroken. Open de melding voor details.' : agenda.runStatus === 'idle' ? 'Start het VTO om samen de onderwerpen te verkennen.' : enabled && (running || !readingDone) ? 'Het gesprek gaat zo verder…' : readingDone && !running ? 'Einde van het VTO. Bekijk het verslag of luister opnieuw.' : 'Druk op afspelen om te luisteren.')}</p></section>
    <footer className="cinema-player"><progress value={voice.progress} max={1} aria-label="Voortgang van de gesproken bijdrage"/><div className="cinema-player-row"><div className="cinema-play-buttons">{agenda.runStatus === 'idle' ? <button className="button button-primary" onClick={() => void startIdle()} disabled={busy || health?.ai.configured === false}><Play size={17}/>Start VTO</button> : enabled && (running || !readingDone) ? <button className="button button-primary" onClick={pause}><Pause size={17}/>Pauzeer</button> : <button className="button button-primary" onClick={resume} disabled={!entries.length && !running}><Play size={17}/>{readingDone && !running ? 'Opnieuw' : voice.paused || currentKey ? 'Verder' : 'Afspelen'}</button>}<button className="icon-button" aria-label={running ? 'Stop VTO' : 'Stop audio'} title={running ? 'Stop VTO' : 'Stop audio'} onClick={() => void stop()} disabled={busy || (!running && !voice.playingId && (!enabled || readingDone))}><Square size={17}/></button></div><span className="cinema-audio-status" role="status"><Headphones size={14}/>{audioStatus}</span><nav className="cinema-tools" aria-label="VTO-details"><button onClick={() => openPanel('agenda')}><List size={17}/><span>Agenda</span></button><button onClick={() => openPanel('insights')}><Lightbulb size={17}/><span>Inzichten</span></button><button onClick={() => openPanel('sources')}><BookOpen size={17}/><span>Bronnen</span></button><button onClick={() => openPanel('report')}><FileText size={17}/><span>Verslag</span></button><button aria-label={fullscreen ? 'Volledig scherm verlaten' : 'Volledig scherm'} title={fullscreen ? 'Volledig scherm verlaten' : 'Volledig scherm'} onClick={() => void toggleFullscreen()}>{fullscreen ? <Minimize size={17}/> : <Maximize size={17}/>}</button>{statusMessage && <button className="cinema-warning" aria-label="Melding openen" title={statusMessage} onClick={() => openPanel('status')}><AlertCircle size={18}/></button>}</nav></div><div className="cinema-disclosure">AI-personages en AI-stemmen · controleer bronnen en hypotheses</div></footer>
    <Dialog open={panel !== null} title={panelTitle} canClose={canLeaveReport} onClose={() => { setPanel(null); setReportDirty(false); }}>
      {panel === 'agenda' && <ol className="cinema-agenda-list">{agenda.sessions.map((session, index) => <li key={session.id}><span>{index + 1}</span><div><strong>{session.title}</strong><small>{session.runStatus === 'completed' ? 'Voorbereid' : session.runStatus === 'running' ? 'Wordt voorbereid' : session.runStatus === 'failed' ? 'Onderbroken' : session.runStatus === 'cancelled' ? 'Gestopt' : 'Volgt'}</small></div><button className="text-button" onClick={() => { setDetailsSessionId(session.id); setPanel('report'); }}>Verslag</button></li>)}</ol>}
      {panel === 'insights' && (liveNotes.length ? <ol className="live-notes" ref={notesList} onScroll={event => { const list = event.currentTarget; followNotes.current = list.scrollHeight - list.clientHeight - list.scrollTop <= 48; }} tabIndex={0} aria-label="Vastgelegde inzichten">{liveNotes.map(entry => <li key={entry.key} className={'live-note note-' + entry.turn.note!.kind}><div><span>{entry.turn.note!.kind === 'hypothesis' ? 'Hypothese · te toetsen' : entry.turn.note!.kind === 'question' ? 'Open vraag' : 'Inzicht'}</span><span>{entry.turn.name} · onderwerp {entry.topicIndex + 1}</span></div><p>{entry.turn.note!.text}</p></li>)}</ol> : <p className="muted">Inzichten verschijnen zodra een AI-personage ze vastlegt.</p>)}
      {panel === 'sources' && <Sources sources={sources}/>}
      {panel === 'status' && <><p>{statusMessage || audioStatus}</p><button className="button button-secondary" onClick={() => setRetry(n => n + 1)}>Verbinding opnieuw controleren</button><p className="muted">{voice.available ? voice.availability : 'Installeer een lokale Nederlandse systeemstem of stel de spraakprovider in.'}</p></>}
      {panel === 'report' && detailsSession && <><div className="details-topic-select"><label htmlFor="details-topic">Onderwerp</label><select id="details-topic" value={detailsSession.id} onChange={event => { if (canLeaveReport()) { setDetailsSessionId(event.target.value); setReportDirty(false); } }}>{agenda.sessions.map((session,index) => <option key={session.id} value={session.id}>{index + 1}. {session.title}</option>)}</select></div><SessionDetails key={detailsSession.id} session={detailsSession} onSaved={updateSession} onDirty={setReportDirty} onListen={turn => { if (!canLeaveReport()) return; setPanel(null); setReportDirty(false); setEnabled(false); setCurrentKey(detailsSession.id + '/' + turn.id); void voice.play(turn, detailsSession.id); }}/></>}
    </Dialog>
  </section>;
}
export function SavedSession({ id, health }: { id: string; health: Health | null }) {
  const [session,setSession] = useState<Session|null>(null); const [error,setError] = useState('');
  const voice = useVoice(id, !!(health?.voice.provider !== 'browser' && health?.voice.configured), health?.voice.provider === 'cloud' ? 'cloud' : health?.voice.provider === 'local' ? 'local' : 'azure');
  useEffect(() => { const controller = new AbortController(); api<Session>('/sessions/' + encodeURIComponent(id), {signal:controller.signal}).then(setSession).catch(e => {if(!isAbort(e))setError(errorText(e));}); return () => controller.abort(); },[id]);
  return <>{error && <ErrorNotice>{error}</ErrorNotice>}{session ? <><h1 className="saved-session-title">{session.title}</h1>{voice.playingId && <button className="button button-secondary" onClick={voice.stop}><Square size={14}/>Stop audio</button>}{voice.message && <p className="inline-warning" role="status">{voice.message}</p>}<SessionDetails session={session} onSaved={setSession} onListen={turn => void voice.play(turn)}/></> : !error && <Loading/>}</>;
}
function sessionSources(session: Session): Citation[] { return [...new Map([{id:'topic',title:session.topic.sourceLabel||'Tax App',url:session.topic.sourceUrl},...session.turns.flatMap(turn => turn.citations)].map(c => [c.url || c.id,c as Citation])).values()]; }
function SessionDetails({ session,onSaved,onListen,onDirty }: { session: Session; onSaved:(s:Session)=>void; onListen:(t:Turn)=>void; onDirty?:(dirty:boolean)=>void }) {
  const [tab,setTab] = useState('transcript'); const [dirty,setDirty] = useState<Record<string,boolean>>({});
  const dirtyChange = useCallback((id:string,value:boolean)=>setDirty(old=>old[id]===value?old:{...old,[id]:value}),[]);
  useEffect(() => { onDirty?.(Object.values(dirty).some(Boolean)); return () => onDirty?.(false); }, [dirty, onDirty]);
  const items = [{id:'transcript',text:'Gesprek'}, {id:'insights',text:'Inzichten'}, {id:'actions',text:'Acties'}, {id:'notes',text:'Notities'}, {id:'review',text:'Review & export'}];
  return <section className="session-details"><div className="details-inner"><div className="detail-tabs" role="tablist" aria-label="Onderdelen van het verslag">{items.map((item,index)=><button key={item.id} role="tab" id={'tab-'+session.id+'-'+item.id} aria-controls={'panel-'+session.id+'-'+item.id} aria-selected={tab===item.id} tabIndex={tab===item.id?0:-1} onClick={()=>setTab(item.id)} onKeyDown={e=>{ let next=index; if(e.key==='ArrowRight')next=(index+1)%items.length;else if(e.key==='ArrowLeft')next=(index+items.length-1)%items.length;else if(e.key==='Home')next=0;else if(e.key==='End')next=items.length-1;else return;e.preventDefault();setTab(items[next].id);document.getElementById('tab-'+session.id+'-'+items[next].id)?.focus();}}>{item.text}{item.id==='actions'&&session.actions.length>0?' ('+session.actions.length+')':''}</button>)}</div>
    <div role="tabpanel" id={'panel-'+session.id+'-transcript'} aria-labelledby={'tab-'+session.id+'-transcript'} hidden={tab!=='transcript'}><SourceLink url={session.topic.sourceUrl} title={session.topic.sourceLabel || 'Tax App'}/>{!!session.discussionQuestions?.length&&<details className="question-history"><summary>Vragen aan tafel</summary><ul>{session.discussionQuestions.map((q,i)=><li key={i}>{q.text}</li>)}</ul></details>}{session.turns.length?session.turns.map((turn,index)=><article className="compact-turn" key={turn.id}><div className="speaker-label"><Avatar agent={turn.agent} small/><strong>{turn.name}</strong><span>{turn.role} · AI</span><button className="listen-button" onClick={()=>onListen(turn)} aria-label={'Luister naar bijdrage '+(index+1)+' van '+turn.name}><Volume2 size={15}/>Luister</button></div><p>{turn.text}</p>{turn.citations.length>0&&<details className="current-sources"><summary>{turn.citations.length} bronverwijzingen</summary><Sources sources={turn.citations}/></details>}</article>):<p className="muted">Nog geen bijdragen.</p>}</div>
    <div role="tabpanel" id={'panel-'+session.id+'-insights'} aria-labelledby={'tab-'+session.id+'-insights'} hidden={tab!=='insights'}>{session.synthesis?<><p className="synthesis-summary">{session.synthesis.summary}</p><Insight title="Gedeelde inzichten" items={session.synthesis.agreements}/><Insight title="Verschillen" items={session.synthesis.disagreements}/><Insight title="Open vragen" items={session.synthesis.openQuestions}/><Insight title="Hypotheses — nog te toetsen" items={session.synthesis.hypotheses||[]}/></>:<p className="muted">De synthese verschijnt na afloop van dit onderwerp.</p>}</div>
    <div role="tabpanel" id={'panel-'+session.id+'-actions'} aria-labelledby={'tab-'+session.id+'-actions'} hidden={tab!=='actions'}><SessionActions session={session} onSaved={onSaved} onDirtyChange={dirtyChange}/></div>
    <div role="tabpanel" id={'panel-'+session.id+'-notes'} aria-labelledby={'tab-'+session.id+'-notes'} hidden={tab!=='notes'}><NotesEditor session={session} onSaved={onSaved} onDirtyChange={dirtyChange}/></div>
    <div role="tabpanel" id={'panel-'+session.id+'-review'} aria-labelledby={'tab-'+session.id+'-review'} hidden={tab!=='review'}><ReviewPanel session={session} onSaved={onSaved} pendingEdits={Object.values(dirty).some(Boolean)}/></div>
  </div></section>;
}
function Insight({title,items}:{title:string;items:string[]}) {return items.length>0?<section className="compact-insight"><h3>{title}</h3><ul>{items.map((text,index)=><li key={index}>{text}</li>)}</ul></section>:null;}
