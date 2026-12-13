import { useEffect, useState } from 'react';
import { Check, Download, Save, ShieldCheck } from 'lucide-react';
import { api, ApiError, errorText, notifyUnauthorized } from './api';
import { Empty, ErrorNotice } from './components';
import type { Action, Session } from './types';

export function useUnsavedWarning(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    const link = (e: MouseEvent) => { const a = (e.target as Element).closest?.('a'); if (a?.hash && a.hash !== window.location.hash && !window.confirm('Je hebt niet-opgeslagen wijzigingen. Wil je deze pagina verlaten?')) { e.preventDefault(); e.stopPropagation(); } };
    window.addEventListener('beforeunload', warn); document.addEventListener('click', link, true);
    return () => { window.removeEventListener('beforeunload', warn); document.removeEventListener('click', link, true); };
  }, [dirty]);
}
export function ActionEditor({ action, sessionId, disabled, onSaved, onDirtyChange }: { action: Action; sessionId: string; disabled?: boolean; onSaved: (s: Session) => void; onDirtyChange?: (id: string, dirty: boolean) => void }) {
  const [text, setText] = useState(action.text);
  const [owner, setOwner] = useState(action.owner);
  const [dueDate, setDueDate] = useState(action.dueDate);
  const [status, setStatus] = useState(action.status);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  useEffect(() => { setText(action.text); setOwner(action.owner); setDueDate(action.dueDate); setStatus(action.status); }, [action.text, action.owner, action.dueDate, action.status]);
  const dirty = text !== action.text || owner !== action.owner || dueDate !== action.dueDate || status !== action.status;
  useUnsavedWarning(dirty);
  useEffect(() => { onDirtyChange?.(action.id, dirty); return () => onDirtyChange?.(action.id, false); }, [action.id, dirty, onDirtyChange]);
  async function save() { setBusy(true); setError(''); setSaved(false); try { const session = await api<Session>('/sessions/' + encodeURIComponent(sessionId) + '/actions/' + encodeURIComponent(action.id), { method: 'PATCH', body: JSON.stringify({ text: text.trim(), owner, dueDate, status }) }); onSaved(session); setSaved(true); } catch (e) { setError(errorText(e)); } finally { setBusy(false); } }
  return <div className={'action-editor' + (action.status === 'done' ? ' action-done' : '')}><div className="action-title"><span className="action-marker">{action.status === 'done' ? <Check size={14}/> : null}</span><label className="action-text-label"><span className="sr-only">Actietekst</span><textarea className="action-text-input" value={text} onChange={e => { setText(e.target.value); setSaved(false); }} maxLength={1000} rows={2} disabled={disabled || busy}/></label></div><form className="action-fields" onSubmit={e => { e.preventDefault(); void save(); }}><label>Eigenaar<input value={owner} onChange={e => { setOwner(e.target.value); setSaved(false); }} placeholder="Nog toewijzen" maxLength={120} disabled={disabled || busy}/></label><label>Streefdatum<input type="date" value={dueDate} onChange={e => { setDueDate(e.target.value); setSaved(false); }} disabled={disabled || busy}/></label><label>Status<select value={status} onChange={e => { setStatus(e.target.value as Action['status']); setSaved(false); }} disabled={disabled || busy}><option value="open">Open</option><option value="done">Afgerond</option></select></label><button className="button button-secondary button-small" disabled={!dirty || !text.trim() || busy || disabled} type="submit"><Save size={14}/>{busy ? 'Opslaan…' : 'Opslaan'}</button></form>{dirty && <span className="field-hint">Niet-opgeslagen wijzigingen</span>}{saved && !dirty && <span className="saved-label" role="status"><Check size={13}/>Opgeslagen</span>}{error && <ErrorNotice>{error}</ErrorNotice>}</div>;
}
export function NotesEditor({ session, onSaved, onDirtyChange }: { session: Session; onSaved: (s: Session) => void; onDirtyChange?: (id: string, dirty: boolean) => void }) {
  const [notes, setNotes] = useState(session.notes);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const dirty = notes !== session.notes;
  useUnsavedWarning(dirty);
  useEffect(() => { onDirtyChange?.('notes', dirty); return () => onDirtyChange?.('notes', false); }, [dirty, onDirtyChange]);
  async function save() { setBusy(true); setError(''); try { const result = await api<Session>('/sessions/' + encodeURIComponent(session.id), { method: 'PATCH', body: JSON.stringify({ notes }) }); onSaved(result); setSaved(true); } catch (e) { setError(errorText(e)); } finally { setBusy(false); } }
  return <section className="notes-panel"><div className="panel-heading"><h2>Jouw notities</h2><span className="subtle-label">Door jou geschreven</span></div><p className="muted">Leg je afwegingen, aanvullingen en afspraken vast. Je notities gaan mee in het verslag.</p><form onSubmit={e => { e.preventDefault(); void save(); }}><label htmlFor="session-notes" className="sr-only">Notities bij dit overleg</label><textarea id="session-notes" className="notes-textarea" value={notes} onChange={e => { setNotes(e.target.value); setSaved(false); }} placeholder="Wat wil je meenemen naar het overleg? Welke nuance ontbreekt nog?" maxLength={16000} disabled={busy}/><div className="form-footer"><span className="field-hint" role="status">{dirty ? 'Nog niet opgeslagen' : saved ? 'Notities opgeslagen' : 'Wijzigingen worden opgeslagen zodra je op Opslaan klikt.'}</span><button type="submit" className="button button-primary" disabled={busy || !dirty}><Save size={16}/>{busy ? 'Opslaan…' : 'Notities opslaan'}</button></div></form>{error && <ErrorNotice>{error}</ErrorNotice>}</section>;
}
export function ReviewPanel({ session, onSaved, pendingEdits = false }: { session: Session; onSaved: (s: Session) => void; pendingEdits?: boolean }) {
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [exporting, setExporting] = useState(false);
  async function review() { setBusy(true); setError(''); try { onSaved(await api<Session>('/sessions/' + encodeURIComponent(session.id), { method: 'PATCH', body: JSON.stringify({ status: session.status === 'reviewed' ? 'draft' : 'reviewed' }) })); setConfirmed(false); } catch (e) { setError(errorText(e)); } finally { setBusy(false); } }
  async function download() { setExporting(true); setError(''); try { const response = await fetch('/api/sessions/' + encodeURIComponent(session.id) + '/export', { credentials: 'same-origin' }); if (response.status === 401) { notifyUnauthorized(); throw new ApiError('Je sessie is verlopen. Log opnieuw in.', 401); } if (!response.ok) { const data = await response.json().catch(() => null); throw new Error(data?.error || 'Exporteren is niet gelukt.'); } const blob = await response.blob(); const url = URL.createObjectURL(blob); const link = document.createElement('a'); link.href = url; link.download = 'vto-overleg-' + session.id.replace(/[^a-zA-Z0-9-]/g, '').slice(0, 50) + '.md'; document.body.appendChild(link); link.click(); link.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 1000); } catch (e) { setError(errorText(e)); } finally { setExporting(false); } }
  const canReview = session.runStatus === 'completed' && !!session.synthesis;
  return <section className="review-panel"><div className="review-icon"><ShieldCheck size={25}/></div><div><span className="eyebrow">DE LAATSTE STAP IS MENSELIJK</span><h2>{session.status === 'reviewed' ? 'Dit overleg is gereviewd.' : 'Klaar voor jouw beoordeling.'}</h2><p>Controleer de fiscale juistheid, bronverwijzingen en vervolgacties. Een AI-concept wordt nooit automatisch een goedgekeurd verslag.</p>{!canReview && <p className="field-hint">Review is beschikbaar zodra het gesprek en de synthese volledig zijn afgerond.</p>}{canReview && session.status !== 'reviewed' && <label className="checkbox-label"><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)}/>Ik heb de inhoud, bronnen en acties beoordeeld.</label>}{pendingEdits && <div className="notice notice-soft">Sla eerst je gewijzigde notities en acties op. Daarna kun je reviewen en exporteren.</div>}<div className="review-buttons"><button className="button button-primary" disabled={busy || pendingEdits || !canReview || (!confirmed && session.status !== 'reviewed')} onClick={() => void review()}><ShieldCheck size={16}/>{busy ? 'Opslaan…' : session.status === 'reviewed' ? 'Terugzetten naar concept' : 'Markeren als gereviewd'}</button><button className="button button-secondary" onClick={() => void download()} disabled={exporting || pendingEdits || session.runStatus === 'running'}><Download size={16}/>{exporting ? 'Exporteren…' : session.status === 'reviewed' ? 'Exporteer verslag' : 'Exporteer concept'}</button></div><p className="export-hint">Markdown (.md) · met bronnen, opgeslagen notities en acties</p>{error && <ErrorNotice>{error}</ErrorNotice>}</div></section>;
}
export function SessionActions({ session, onSaved, onDirtyChange }: { session: Session; onSaved: (s: Session) => void; onDirtyChange?: (id: string, dirty: boolean) => void }) { return <section><div className="panel-heading"><h2>Van inzicht naar actie</h2><span className="subtle-label">{session.actions.filter(a => a.status === 'done').length}/{session.actions.length} afgerond</span></div><p className="muted">AI-voorstellen, geen opdrachten. Beoordeel ze en wijs de gewenste vervolgstappen toe.</p>{session.actions.length ? session.actions.map(a => <ActionEditor key={a.id} action={a} sessionId={session.id} disabled={session.runStatus === 'running'} onSaved={onSaved} onDirtyChange={onDirtyChange}/>) : <Empty title="De vervolgstappen komen na het gesprek" icon="check"><p>Na een afgeronde discussieronde stelt de AI-tafel acties voor.</p></Empty>}</section>; }
