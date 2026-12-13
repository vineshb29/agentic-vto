import { useMemo, useState } from 'react';
import { ArrowUpRight, LoaderCircle, Trash2 } from 'lucide-react';
import { api, dateLabel, errorText } from './api';
import Dialog from './Dialog';
import { ErrorNotice } from './components';
import type { AgendaSummary, SessionSummary } from './types';

export interface HistoryItem { kind: 'agenda' | 'session'; id: string; title: string; updatedAt: string; running: boolean; sessionIds: string[] }
export default function HistoryManager({ open, agendas, sessions, currentId, onClose, onOpen, onBeforeDelete, onDeleted }: { open: boolean; agendas: AgendaSummary[]; sessions: SessionSummary[]; currentId: string; onClose: () => void; onOpen: (item: HistoryItem) => void; onBeforeDelete: (item: HistoryItem) => void; onDeleted: (item: HistoryItem) => void }) {
  const [target, setTarget] = useState<HistoryItem | null>(null); const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  const items = useMemo<HistoryItem[]>(() => [...agendas.map(item => ({ kind: 'agenda' as const, id: item.id, title: item.title, updatedAt: item.updatedAt, running: item.runStatus === 'running', sessionIds: item.sessionIds })), ...sessions.map(item => ({ kind: 'session' as const, id: item.id, title: item.title, updatedAt: item.updatedAt, running: item.runStatus === 'running', sessionIds: [] }))].sort((a,b) => b.updatedAt.localeCompare(a.updatedAt)), [agendas, sessions]);
  function close() { if (busy) return; setTarget(null); setError(''); onClose(); }
  async function remove() {
    if (!target || busy || target.running) return; setBusy(true); setError(''); onBeforeDelete(target);
    try { await api<void>('/' + (target.kind === 'agenda' ? 'agendas' : 'sessions') + '/' + encodeURIComponent(target.id), { method: 'DELETE' }); onDeleted(target); setTarget(null); }
    catch (failure) { setError(errorText(failure)); }
    finally { setBusy(false); }
  }
  return <Dialog open={open} title={target ? 'Definitief verwijderen?' : 'VTO’s beheren'} onClose={close} canClose={() => !busy}>{target ? <section className="delete-confirmation"><span className="delete-confirm-icon"><Trash2 size={22}/></span><h3>{target.title}</h3><p>{target.kind === 'agenda' ? 'Dit verwijdert het VTO en alle bijbehorende overleggen, notities en acties.' : 'Dit verwijdert het overleg, de notities en acties.'} Dit kan niet ongedaan worden gemaakt.</p><p className="muted">De oorspronkelijke Tax App-bronnen blijven behouden.</p>{error && <ErrorNotice>{error}</ErrorNotice>}<div className="delete-confirm-buttons"><button className="button button-secondary" disabled={busy} onClick={() => { setTarget(null); setError(''); }}>Annuleren</button><button className="button button-danger" disabled={busy} onClick={() => void remove()}>{busy ? <LoaderCircle size={15} className="spin"/> : <Trash2 size={15}/>} {busy ? 'Verwijderen…' : 'Definitief verwijderen'}</button></div></section> : items.length ? <ul className="history-manager-list">{items.map(item => <li key={item.kind + item.id} data-testid={'history-' + item.kind + '-' + item.id}><div><span className="history-kind">{item.kind === 'agenda' ? 'VTO' : 'Los overleg'}{currentId === item.id ? ' · geopend' : ''}</span><button className="history-open" onClick={() => { onOpen(item); close(); }}>{item.title}<ArrowUpRight size={15}/></button><span className="history-date">{dateLabel(item.updatedAt)}{item.running ? ' · in voorbereiding' : ''}</span></div><button className="icon-button history-delete" aria-label={'Verwijder ' + item.title} title={item.running ? 'Stop het VTO voordat je het verwijdert.' : 'Verwijderen'} disabled={item.running} onClick={() => { setError(''); setTarget(item); }}><Trash2 size={17}/></button></li>)}</ul> : <p className="history-empty">Er zijn nog geen opgeslagen VTO’s of overleggen.</p>}</Dialog>;
}
