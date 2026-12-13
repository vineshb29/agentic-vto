import dagre from '@dagrejs/dagre';

export type VisualKind = 'claim' | 'challenge' | 'example' | 'action' | 'hypothesis';
export interface VisualCue {
  start: number; end: number; title: string; nodeIds: string[]; edgeIndexes: number[]; kind: VisualKind;
}
export interface DiscussionDiagram {
  title: string;
  nodes: { id: string; label: string }[];
  edges: { from: string; to: string; label?: string }[];
}
export interface DiagramEdge { from: string; to: string; label?: string; index: number }
export interface SafeDiagram { title: string; nodes: { id: string; label: string }[]; edges: DiagramEdge[] }
export interface VisualSelection {
  cue: VisualCue | null;
  mode: 'cue' | 'lexical' | 'overview' | 'callout';
  title: string;
  kind: VisualKind | null;
  focusNodeIds: string[];
  focusEdgeIndexes: number[];
  revealedNodeIds: string[];
  revealedEdgeIndexes: number[];
}
const KINDS = new Set<VisualKind>(['claim', 'challenge', 'example', 'action', 'hypothesis']);
const safeId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(value);
const label = (value: unknown, max: number) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : '';

export function sanitizeDiagram(diagram?: DiscussionDiagram): SafeDiagram {
  const ids = new Set<string>();
  const nodes = (Array.isArray(diagram?.nodes) ? diagram.nodes : []).slice(0, 6).flatMap(node => {
    if (!node || !safeId(node.id) || ids.has(node.id) || !label(node.label, 120)) return [];
    ids.add(node.id);
    return [{ id: node.id, label: label(node.label, 120) }];
  });
  const edges = (Array.isArray(diagram?.edges) ? diagram.edges : []).slice(0, 8).flatMap((edge, index) => {
    if (!edge || !ids.has(edge.from) || !ids.has(edge.to) || edge.from === edge.to) return [];
    return [{ from: edge.from, to: edge.to, label: label(edge.label, 100) || undefined, index }];
  });
  return { title: label(diagram?.title, 160), nodes, edges };
}
function usableCues(cues?: VisualCue[]): VisualCue[] {
  return (Array.isArray(cues) ? cues : []).slice(0, 5).filter(cue => cue &&
    Number.isInteger(cue.start) && Number.isInteger(cue.end) && cue.start >= 0 && cue.end > cue.start && cue.end <= 6000 &&
    KINDS.has(cue.kind) && !!label(cue.title, 100) && Array.isArray(cue.nodeIds) && Array.isArray(cue.edgeIndexes));
}

/** Selection uses the audio cursor exclusively; it never estimates progress from a timer. */
export function activeCueAt(cues: VisualCue[] | undefined, charIndex: number | undefined): VisualCue | null {
  if (!Number.isFinite(charIndex) || charIndex! < 0) return null;
  return usableCues(cues).filter(cue => cue.start <= charIndex! && charIndex! < cue.end)
    .sort((a, b) => b.start - a.start || a.end - b.end)[0] || null;
}
const STOP_WORDS = new Set('aan alle als bij dat deze die dit door een geen het hun iets met naar niet nog ook onze over voor van veel wel wie zijn wordt worden welke kunnen moet moeten onder tussen dan tot uit meer maar geldt vraag vragen toets toetsen'.split(' '));
const SHORT_TERMS = new Set(['btw', 'vpb', 'vat', 'eu', 'tp', 'ib']);
function terms(value: string): Set<string> {
  const normalized = value.normalize('NFKD').replace(/\p{M}/gu, '').toLocaleLowerCase('nl');
  return new Set((normalized.match(/[\p{L}\p{N}]+/gu) || []).filter(word =>
    !STOP_WORDS.has(word) && (word.length >= 4 || SHORT_TERMS.has(word)) && !/^\d+$/.test(word)));
}
function overlap(value: string, spoken: Set<string>): boolean {
  return [...terms(value)].some(word => spoken.has(word));
}

export function selectVisualState({ diagram, cues, charIndex, caption = '', note }: {
  diagram?: DiscussionDiagram; cues?: VisualCue[]; charIndex?: number; caption?: string; note?: { text: string; kind: string };
}): VisualSelection {
  const graph = sanitizeDiagram(diagram), allowedIds = new Set(graph.nodes.map(node => node.id));
  const available = usableCues(cues), cue = activeCueAt(available, charIndex);
  const focusedIds = new Set<string>(), focusedEdges = new Set<number>();
  const addCueReferences = (item: VisualCue, ids: Set<string>, edges: Set<number>) => {
    for (const id of item.nodeIds) if (allowedIds.has(id)) ids.add(id);
    for (const index of item.edgeIndexes) {
      const edge = graph.edges.find(candidate => candidate.index === index);
      if (edge) { edges.add(index); ids.add(edge.from); ids.add(edge.to); }
    }
  };
  if (cue) addCueReferences(cue, focusedIds, focusedEdges);
  const spoken = terms(label(caption, 3000));
  if (!cue) {
    for (const node of graph.nodes) if (overlap(node.label, spoken)) focusedIds.add(node.id);
    for (const edge of graph.edges) if (edge.label && overlap(edge.label, spoken)) {
      focusedEdges.add(edge.index); focusedIds.add(edge.from); focusedIds.add(edge.to);
    }
  }
  for (const edge of graph.edges) if (focusedIds.has(edge.from) && focusedIds.has(edge.to)) focusedEdges.add(edge.index);
  const revealedIds = new Set<string>(), revealedEdges = new Set<number>();
  if (available.length && Number.isFinite(charIndex) && charIndex! >= 0) {
    for (const item of available) if (item.start <= charIndex!) addCueReferences(item, revealedIds, revealedEdges);
  } else {
    graph.nodes.forEach(node => revealedIds.add(node.id));
    graph.edges.forEach(edge => revealedEdges.add(edge.index));
  }
  focusedIds.forEach(id => revealedIds.add(id)); focusedEdges.forEach(index => revealedEdges.add(index));
  const mode = cue ? 'cue' : focusedIds.size || focusedEdges.size ? 'lexical' : graph.nodes.length ? 'overview' : 'callout';
  const kind = cue?.kind || (note?.kind === 'hypothesis' ? 'hypothesis' : note?.kind === 'question' ? 'challenge' : null);
  return {
    cue, mode, kind,
    title: cue?.title || (mode === 'lexical' ? graph.nodes.filter(node => focusedIds.has(node.id)).map(node => node.label).slice(0, 2).join(' · ') : graph.title || label(note?.text, 500) || label(caption, 500)),
    focusNodeIds: [...focusedIds], focusEdgeIndexes: [...focusedEdges],
    revealedNodeIds: [...revealedIds], revealedEdgeIndexes: [...revealedEdges],
  };
}

export interface GraphPoint { x: number; y: number }
export interface LabelLayout { lines: string[]; width: number; height: number; fontSize: number }
export interface DiagramNodeLayout { id: string; label: string; lines: string[]; width: number; height: number; position: GraphPoint }
export interface DiagramEdgeLayout extends DiagramEdge { points: GraphPoint[]; path: string; labelLayout?: LabelLayout & GraphPoint }
export interface DiagramLayout { nodes: DiagramNodeLayout[]; edges: DiagramEdgeLayout[]; width: number; height: number; direction: 'TB' | 'LR' }

/** Conservative Arial metrics keep layout deterministic, including during server rendering. */
export function estimateLabelWidth(text: string, fontSize = 22): number {
  let units = 0;
  for (const character of text.normalize('NFC')) {
    units += /\s/u.test(character) ? .32 : /[ilI1|.,:;'!]/u.test(character) ? .3 : /[MW@%mw]/u.test(character) ? .85
      : /[A-Z0-9]/u.test(character) ? .65 : /[/()\-]/u.test(character) ? .4 : .57;
  }
  return Math.ceil(units * fontSize * 1.08);
}

/** Break only at whitespace or after a slash; never cut a Dutch compound word. */
export function wrapDiagramLabel(text: string, preferredWidth = 220, fontSize = 22): LabelLayout {
  const parts = text.trim().split(/\s+|(?<=\/)/u).filter(Boolean);
  const contentWidth = Math.max(preferredWidth, ...parts.map(part => estimateLabelWidth(part, fontSize)));
  const lines: string[] = [];
  let line = '';
  for (const part of parts) {
    const next = line + (line && !line.endsWith('/') ? ' ' : '') + part;
    if (line && estimateLabelWidth(next, fontSize) > contentWidth) { lines.push(line); line = part; }
    else line = next;
  }
  if (line) lines.push(line);
  return { lines, width: Math.max(1, ...lines.map(item => estimateLabelWidth(item, fontSize))), height: lines.length * Math.ceil(fontSize * 1.3), fontSize };
}

export function routedEdgePath(points: GraphPoint[]): string {
  if (!points.length) return '';
  const commands = ['M ' + points[0].x + ' ' + points[0].y];
  for (let index = 1; index < points.length - 1; index += 1) {
    const previous = points[index - 1], point = points[index], next = points[index + 1];
    const incoming = Math.hypot(point.x - previous.x, point.y - previous.y), outgoing = Math.hypot(next.x - point.x, next.y - point.y);
    const radius = Math.min(10, incoming / 2, outgoing / 2);
    if (!incoming || !outgoing) { commands.push('L ' + point.x + ' ' + point.y); continue; }
    const enter = { x: point.x - (point.x - previous.x) * radius / incoming, y: point.y - (point.y - previous.y) * radius / incoming };
    const leave = { x: point.x + (next.x - point.x) * radius / outgoing, y: point.y + (next.y - point.y) * radius / outgoing };
    commands.push('L ' + enter.x + ' ' + enter.y, 'Q ' + point.x + ' ' + point.y + ' ' + leave.x + ' ' + leave.y);
  }
  if (points.length > 1) commands.push('L ' + points.at(-1)!.x + ' ' + points.at(-1)!.y);
  return commands.join(' ');
}

function dagreDiagram(diagram: SafeDiagram, direction: 'TB' | 'LR', preferredWidth: number): DiagramLayout {
  const graph = new dagre.graphlib.Graph({ multigraph: true });
  graph.setGraph({ rankdir: direction, ranker: 'network-simplex', acyclicer: 'greedy', nodesep: 56, ranksep: 90, edgesep: 32, marginx: 28, marginy: 28 });
  graph.setDefaultEdgeLabel(() => ({}));
  const dimensions = new Map(diagram.nodes.map(node => {
    const label = wrapDiagramLabel(node.label, preferredWidth - 40);
    const size = { ...label, width: Math.max(190, label.width + 40), height: Math.max(100, label.height + 38) };
    graph.setNode(node.id, { width: size.width, height: size.height });
    return [node.id, size];
  }));
  const labels = new Map(diagram.edges.map(edge => {
    const label = edge.label ? wrapDiagramLabel(edge.label, 166, 16) : undefined;
    const padded = label ? { ...label, width: label.width + 20, height: label.height + 12 } : undefined;
    graph.setEdge(edge.from, edge.to, { width: padded?.width || 0, height: padded?.height || 0,
      labelpos: 'c', labeloffset: 14, minlen: 1 }, String(edge.index));
    return [edge.index, padded];
  }));
  dagre.layout(graph);
  const nodes = diagram.nodes.map(node => {
    const placed = graph.node(node.id), size = dimensions.get(node.id)!;
    return { ...node, lines: size.lines, width: size.width, height: size.height,
      position: { x: placed.x - size.width / 2, y: placed.y - size.height / 2 } };
  });
  const edges = diagram.edges.map(edge => {
    const placed = graph.edge(edge.from, edge.to, String(edge.index)), label = labels.get(edge.index);
    const points = placed.points.map((point: GraphPoint) => ({ x: point.x, y: point.y }));
    return { ...edge, points, path: routedEdgePath(points), ...(label ? { labelLayout: { ...label, x: placed.x, y: placed.y } } : {}) };
  });
  return { nodes, edges, width: graph.graph().width || 1, height: graph.graph().height || 1, direction };
}

/** Dagre reserves space for nodes and edge labels; choose the direction that best fits the viewport. */
export function layoutGraph(diagram?: DiscussionDiagram, width = 680, height = 420): DiagramLayout {
  const graph = sanitizeDiagram(diagram);
  if (!graph.nodes.length) return { nodes: [], edges: [], width: 1, height: 1, direction: 'TB' };
  const preferred = Math.max(220, Math.min(280, width * .36));
  const vertical = dagreDiagram(graph, 'TB', preferred), horizontal = dagreDiagram(graph, 'LR', preferred);
  const scale = (layout: DiagramLayout) => Math.min(Math.max(1, width) / layout.width, Math.max(1, height) / layout.height);
  return scale(horizontal) > scale(vertical) * 1.08 ? horizontal : vertical;
}

/** Project every route and label into the measured canvas, not an initial/default viewport. */
export function diagramViewport(bounds: { width: number; height: number }, canvasWidth: number, canvasHeight: number, maxZoom = 1.25) {
  if (![bounds.width, bounds.height, canvasWidth, canvasHeight, maxZoom].every(value => Number.isFinite(value) && value > 0)) return null;
  const padding = Math.min(14, canvasWidth * .04, canvasHeight * .04);
  const zoom = Math.min(maxZoom, (canvasWidth - 2 * padding) / bounds.width, (canvasHeight - 2 * padding) / bounds.height);
  return { x: (canvasWidth - bounds.width * zoom) / 2, y: (canvasHeight - bounds.height * zoom) / 2, zoom };
}

/** Compatibility view for consumers that require only top-to-bottom node positions. */
export function layoutDiagram(diagram: DiscussionDiagram | undefined, width = 680): DiagramNodeLayout[] {
  const graph = sanitizeDiagram(diagram);
  return graph.nodes.length ? dagreDiagram(graph, 'TB', Math.max(220, Math.min(280, width * .36))).nodes : [];
}
