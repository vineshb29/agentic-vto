import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Check, ChevronDown, LoaderCircle, Play, Search, X } from 'lucide-react';
import { api, dateLabel, errorText, isAbort } from './api';
import { Empty, ErrorNotice, Loading, SourceLink } from './components';
import { amsterdamToday, shiftDate, topicDateRange } from './dateRange';
import { groupTopics, topicKey } from './topicIdentity';
import './planner.css';
import type { Topic, TopicPage } from './types';

export default function Planner({ onStart, busy, error, aiAvailable }: { onStart: (topics: Topic[], title: string) => void; busy: boolean; error: string; aiAvailable: boolean }) {
  const [date, setDate] = useState(amsterdamToday); const [mode, setMode] = useState<'day' | 'week'>('week');
  const [search, setSearch] = useState(''); const [category, setCategory] = useState('');
  const [selected, setSelected] = useState<Map<string, Topic>>(new Map());
  const [page, setPage] = useState<TopicPage | null>(null); const [categories, setCategories] = useState<string[]>([]);
  const [loading, setLoading] = useState(true); const [more, setMore] = useState(false); const [fetchError, setFetchError] = useState('');
  const [retry, setRetry] = useState(0); const extraRequest = useRef<AbortController | null>(null); const epoch = useRef(0);
  const range = useMemo(() => topicDateRange(date, mode), [date, mode]);
  const visibleTopics = useMemo(() => groupTopics(page?.topics || []), [page?.topics]);
  useEffect(() => { setSelected(new Map()); }, [date, mode]);
  useEffect(() => {
    const controller = new AbortController(); const current = ++epoch.current; extraRequest.current?.abort(); setMore(false); setPage(null); setFetchError('');
    if (!range) { setLoading(false); return; }
    setLoading(true);
    const timer = window.setTimeout(() => {
      api<TopicPage>('/topics?' + new URLSearchParams({ search, category, ...range }), { signal: controller.signal }).then(data => { if (current !== epoch.current || controller.signal.aborted) return; setPage(data); setCategories(old => [...new Set([...old, ...data.categories])].sort((a,b) => a.localeCompare(b,'nl'))); }).catch(e => { if (!isAbort(e)) setFetchError(errorText(e)); }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, search ? 250 : 0);
    return () => { controller.abort(); extraRequest.current?.abort(); epoch.current++; window.clearTimeout(timer); };
  }, [range, search, category, retry]);
  async function loadMore() {
    if (!page?.nextCursor || !range) return;
    const controller = new AbortController(); extraRequest.current?.abort(); extraRequest.current = controller; const current = epoch.current; setMore(true); setFetchError('');
    try { const result = await api<TopicPage>('/topics?' + new URLSearchParams({ search, category, ...range, cursor: page.nextCursor }), { signal: controller.signal }); if (controller.signal.aborted || current !== epoch.current) return; setPage(old => old ? { ...result, topics: [...old.topics, ...result.topics.filter(t => !old.topics.some(o => o.id === t.id))] } : result); } catch(e) { if (!isAbort(e) && current === epoch.current) setFetchError(errorText(e)); } finally { if (!controller.signal.aborted && current === epoch.current) setMore(false); }
  }
  function toggle(topic: Topic) { setSelected(old => { const next = new Map(old); const key = topicKey(topic); if (next.has(key)) next.delete(key); else if (next.size < 6) next.set(key, topic); return next; }); }
  const period = range ? mode === 'day' ? dateLabel(range.from) : dateLabel(range.from) + ' – ' + dateLabel(range.to) : 'Kies een datum';
  return <section className="planner">
    <div className="planner-heading"><h1>Vaktechnisch overleg</h1><p>Selecteer maximaal 6 onderwerpen.</p></div>
    <div className="period-toolbar"><div className="segmented" role="group" aria-label="Periode"><button aria-pressed={mode === 'day'} onClick={() => setMode('day')}>Dag</button><button aria-pressed={mode === 'week'} onClick={() => setMode('week')}>Week</button></div><div className="date-control"><button className="icon-button" aria-label={mode === 'day' ? 'Vorige dag' : 'Vorige week'} disabled={!range || busy} onClick={() => setDate(shiftDate(date, mode === 'day' ? -1 : -7))}><ArrowLeft size={16}/></button><label><span className="sr-only">Datum van het VTO</span><input type="date" value={date} onChange={e => setDate(e.target.value)} disabled={busy}/></label><button className="icon-button" aria-label={mode === 'day' ? 'Volgende dag' : 'Volgende week'} disabled={!range || busy} onClick={() => setDate(shiftDate(date, mode === 'day' ? 1 : 7))}><ArrowRight size={16}/></button></div><span className="period-caption">{period}</span></div>
    <div className="planner-filters"><label className="search-field"><Search size={18}/><span className="sr-only">Zoek onderwerpen</span><input type="search" placeholder="Zoek een onderwerp…" value={search} onChange={e => setSearch(e.target.value)} maxLength={200}/>{search && <button className="icon-button" aria-label="Zoekopdracht wissen" onClick={() => setSearch('')}><X size={15}/></button>}</label><label><span className="sr-only">Categorie</span><select value={category} onChange={e => setCategory(e.target.value)}><option value="">Alle categorieën</option>{categories.map(c => <option key={c}>{c}</option>)}</select></label></div>
    {selected.size > 0 && <div className="selected-topics" aria-label="Geselecteerde onderwerpen">{[...selected].map(([key, topic]) => <button key={key} onClick={() => toggle(topic)} title={'Verwijder ' + topic.title}><Check size={12}/><span>{topic.title}</span><X size={12}/></button>)}</div>}
    {fetchError && <ErrorNotice retry={() => setRetry(n => n + 1)}>{fetchError}</ErrorNotice>}{page?.warning && <p className="inline-warning" role="status">{page.warning}</p>}
    {loading ? <Loading text="Onderwerpen ophalen…"/> : !range ? <Empty title="Kies een geldige datum"><p>Selecteer een dag of een week.</p></Empty> : !visibleTopics.length ? !fetchError && <Empty title="Geen onderwerpen in deze periode"><p>{search || category ? 'Pas je zoekterm of categorie aan, of kies een andere periode.' : 'Kies een andere dag of week.'}</p></Empty> : <><div className="topic-list-heading"><span>{visibleTopics.length} onderwerpen</span><span>{selected.size}/6 geselecteerd</span></div><div className="topic-rows">{visibleTopics.map(({ key, topic, categories: topicCategories, detail }) => <article key={key} className={'topic-row' + (selected.has(key) ? ' is-selected' : '')}><label className="topic-choice"><input type="checkbox" checked={selected.has(key)} disabled={busy || (!selected.has(key) && selected.size >= 6)} onChange={() => toggle(topic)}/><span><strong>{topic.title}</strong>{detail && <span className="topic-row-detail" title={detail}>{detail}</span>}<span className="topic-row-meta">{topicCategories.join(' · ') || 'Niet gecategoriseerd'}<span>·</span>{dateLabel(topic.date)}</span></span></label><details className="topic-preview"><summary aria-label={'Broninformatie voor ' + topic.title}><ChevronDown size={17}/></summary><div>{topic.summary && <p>{topic.summary}</p>}<SourceLink url={topic.sourceUrl} title={topic.sourceLabel || 'Tax App'}/></div></details></article>)}</div>{page?.nextCursor && <div className="load-more"><button className="button button-secondary" disabled={more} onClick={() => void loadMore()}>{more ? 'Ophalen…' : 'Meer onderwerpen'}</button></div>}</>}
    {error && <ErrorNotice>{error}</ErrorNotice>}
    <div className="start-bar"><div><strong>{selected.size ? selected.size + ' onderwerp' + (selected.size > 1 ? 'en' : '') + ' geselecteerd' : 'Kies je onderwerpen'}</strong><span>AI-gesprek met automatisch geluid · controleer de bronnen</span></div><button className="button button-primary" disabled={!selected.size || busy || !aiAvailable} onClick={() => onStart([...selected.values()], 'VTO · ' + period)}>{busy ? <LoaderCircle className="spin" size={17}/> : <Play size={17}/>} {busy ? 'VTO starten…' : 'Start VTO'}</button></div>
    {!aiAvailable && <p className="inline-warning">De AI-verbinding is niet geconfigureerd.</p>}
  </section>;
}
