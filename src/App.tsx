import { useCallback, useEffect, useState } from 'react';
import { Archive, ArrowLeft, Info, LogOut } from 'lucide-react';
import AuthGate from './AuthGate';
import HistoryManager from './HistoryManager';
import type { HistoryItem } from './HistoryManager';
import Dialog from './Dialog';
import { api, dateLabel, errorText, isAbort, stopPrivateAudio } from './api';
import { ErrorNotice } from './components';
import Planner from './Planner';
import { AgendaTheatre, SavedSession } from './Theatre';
import { primeDutchSpeech } from './useVoice';
import type { Agenda, AgendaSummary, Health, SessionSummary, Topic } from './types';

function route() { const [kind, encoded] = window.location.hash.slice(1).split('/'); try { return { kind: kind === 'vto' || kind === 'overleg' ? kind : 'planner', id: encoded ? decodeURIComponent(encoded) : '' }; } catch { return { kind: 'planner', id: '' }; } }
export default function App() { return <AuthGate>{logout => <WorkspaceApp onLogout={logout}/>}</AuthGate>; }
function WorkspaceApp({ onLogout }: { onLogout: () => Promise<void> }) {
  const [view, setView] = useState(route); const [info, setInfo] = useState(false); const [manage, setManage] = useState(false);
  const [health, setHealth] = useState<Health | null>(null); const [healthError, setHealthError] = useState('');
  const [agendas, setAgendas] = useState<AgendaSummary[]>([]); const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  const [autoplayId, setAutoplayId] = useState(''); const [reload, setReload] = useState(0);
  useEffect(() => { const change = () => { setView(route()); window.scrollTo({ top: 0 }); requestAnimationFrame(() => document.getElementById('main-content')?.focus()); }; window.addEventListener('hashchange', change); return () => window.removeEventListener('hashchange', change); }, []);
  useEffect(() => {
    const controller = new AbortController();
    api<Health>('/health', { signal: controller.signal }).then(data => { setHealth(data); setHealthError(''); }).catch(e => { if (!isAbort(e)) setHealthError(errorText(e)); });
    api<{ agendas: AgendaSummary[] }>('/agendas?summary=1', { signal: controller.signal }).then(data => setAgendas(data.agendas)).catch(e => { if (!isAbort(e)) setError(errorText(e)); });
    api<{ sessions: SessionSummary[] }>('/sessions?summary=1', { signal: controller.signal }).then(data => setSessions(data.sessions)).catch(() => {});
    return () => controller.abort();
  }, [reload, view.kind]);
  const savedAgenda = useCallback((agenda: Agenda) => { const { id, title, focus, createdAt, updatedAt, runStatus, currentIndex, sessionIds, error } = agenda; setAgendas(old => [{ id, title, focus, createdAt, updatedAt, runStatus, currentIndex, sessionIds, error }, ...old.filter(a => a.id !== id)]); }, []);
  async function start(topics: Topic[], title: string) {
    primeDutchSpeech(); setBusy(true); setError(''); let created: Agenda | null = null;
    try { created = await api<Agenda>('/agendas', { method: 'POST', body: JSON.stringify({ topicIds: topics.map(t => t.id), title }) }); savedAgenda(created); await api('/agendas/' + encodeURIComponent(created.id) + '/start', { method: 'POST', body: '{}' }); setAutoplayId(created.id); window.location.hash = '#vto/' + encodeURIComponent(created.id); } catch(e) { setError(errorText(e)); if (created) window.location.hash = '#vto/' + encodeURIComponent(created.id); } finally { setBusy(false); }
  }
  const agendaSessionIds = new Set(agendas.flatMap(a => a.sessionIds));
  const standalone = sessions.filter(s => !agendaSessionIds.has(s.id));
  const selection = view.kind === 'planner' ? '' : view.kind + '/' + view.id;
  const cinema = view.kind === 'vto';
  const affectsCurrent = (item: HistoryItem) => item.id === view.id || (view.kind === 'overleg' && item.sessionIds.includes(view.id));
  function deleted(item: HistoryItem) {
    if (item.kind === 'agenda') { setAgendas(old => old.filter(agenda => agenda.id !== item.id)); setSessions(old => old.filter(session => !item.sessionIds.includes(session.id))); }
    else setSessions(old => old.filter(session => session.id !== item.id));
    if (affectsCurrent(item)) { stopPrivateAudio(); setAutoplayId(''); setError(''); window.location.hash = '#'; }
  }
  return <div className={'minimal-app company-app' + (cinema ? ' cinema-app' : '')}><a className="skip-link" href="#main-content" onClick={e => { e.preventDefault(); document.getElementById('main-content')?.focus(); }}>Ga naar inhoud</a><header className="studio-header"><a className="studio-brand" href="#" aria-label="Company VTO, nieuwe agenda"><img className="company-header-logo" src="/company-logo.png" alt="Company" width="119" height="50"/><span>VTO Studio</span></a><div className="studio-header-controls">{(agendas.length > 0 || standalone.length > 0) && <label className="history-select"><span className="sr-only">Open opgeslagen VTO</span><select value={selection} onChange={e => { setAutoplayId(''); setError(''); window.location.hash = e.target.value ? '#' + e.target.value : '#'; }} disabled={busy}><option value="">Nieuw VTO</option>{agendas.length > 0 && <optgroup label="VTO-agenda’s">{agendas.map(a => <option key={a.id} value={'vto/' + a.id}>{a.title || dateLabel(a.createdAt)}{a.runStatus === 'running' ? ' · bezig' : ''}</option>)}</optgroup>}{standalone.length > 0 && <optgroup label="Opgeslagen overleggen">{standalone.map(s => <option key={s.id} value={'overleg/' + s.id}>{s.title}</option>)}</optgroup>}</select></label>}<button className="icon-button" aria-label="VTO’s beheren" title="VTO’s beheren" onClick={() => setManage(true)}><Archive size={18}/></button><button className="icon-button" aria-label="Over dit VTO en verbindingsstatus" aria-expanded={info} onClick={() => setInfo(v => !v)}><Info size={18}/></button><button className="icon-button" aria-label="Uitloggen" title="Uitloggen" onClick={() => void onLogout()}><LogOut size={18}/></button></div></header>
    <main id="main-content" tabIndex={-1} className={"studio-main" + (cinema ? " cinema-main" : "")}><Dialog open={info} title="Over dit VTO" onClose={() => setInfo(false)}><p>Vier fictieve AI-personages, geen Company-medewerkers. AI kan fouten maken. Controleer de bronnen en hypotheses vóór gebruik.</p><p>Tax App: {health?.data.connected ? 'verbonden' : health?.data.message || healthError || 'verbinding wordt gecontroleerd'}. Onderwerpen worden alleen gelezen. {health?.execution === 'request-driven' ? 'Overleggen worden opgeslagen in de afgeschermde VTO-werkruimte. Nieuwe bijdragen worden voorbereid zolang dit VTO geopend is; je kunt later verdergaan.' : 'Overleggen worden lokaal opgeslagen.'}</p><p>{health?.voice.provider === 'cloud' && health.voice.configured ? 'De Nederlandse spraaksynthese draait in de cloud. Het gesprek wordt gegenereerd met Azure AI.' : health?.voice.provider === 'local' && health.voice.configured ? 'De Nederlandse spraaksynthese draait lokaal. Het gesprek zelf wordt gegenereerd met Azure AI.' : health?.voice.provider === 'azure' && health.voice.configured ? 'Azure-spraakdeployment ingesteld, met Nederlandse browserstem als terugval.' : 'Gesproken output gebruikt een Nederlandse apparaatstem, als die beschikbaar is.'}</p><button className="text-button" onClick={() => setReload(n => n + 1)}>Verbinding opnieuw controleren</button></Dialog>
      {view.kind === 'planner' ? <Planner onStart={(topics, title) => void start(topics, title)} busy={busy} error={error || healthError} aiAvailable={health?.ai.configured !== false}/> : <>{!cinema && <><a href="#" className="back-link" onClick={() => { setAutoplayId(''); setError(''); }}><ArrowLeft size={15}/>Nieuw VTO</a>{error && <ErrorNotice>{error}</ErrorNotice>}</>}{view.kind === 'vto' ? <AgendaTheatre key={view.id} id={view.id} health={health} autoPlay={autoplayId === view.id} onSaved={savedAgenda} notice={error || healthError}/> : <SavedSession key={view.id} id={view.id} health={health}/>}</>}
      <HistoryManager open={manage} agendas={agendas} sessions={standalone} currentId={view.id} onClose={() => setManage(false)} onOpen={item => { setAutoplayId(''); setError(''); window.location.hash = '#' + (item.kind === 'agenda' ? 'vto/' : 'overleg/') + encodeURIComponent(item.id); }} onBeforeDelete={item => { if (affectsCurrent(item)) stopPrivateAudio(); }} onDeleted={deleted}/>
    </main>
  </div>;
}
