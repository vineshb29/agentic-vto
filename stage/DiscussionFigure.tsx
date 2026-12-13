import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ReactFlow, Background, BaseEdge, EdgeLabelRenderer, Handle, MarkerType, Position, useReactFlow, type Node, type Edge, type NodeProps, type EdgeProps, type Viewport } from '@xyflow/react';
import { diagramViewport, layoutGraph, sanitizeDiagram, selectVisualState, type DiscussionDiagram, type DiagramEdgeLayout, type VisualCue } from './visualCues';
import '@xyflow/react/dist/style.css';
import './figure.css';

export type { DiscussionDiagram, VisualCue } from './visualCues';
export interface DiscussionFigureProps {
  diagram?: DiscussionDiagram;
  cues?: VisualCue[];
  charIndex?: number;
  playing?: boolean;
  caption?: string;
  note?: { text: string; kind: string };
  cinema?: boolean;
  expanded?: boolean;
}
type ExplanationNode = Node<{ label: string; lines: string[]; ordinal: number; direction: 'TB' | 'LR' }, 'explanation'>;
type ExplanationEdge = Edge<{ route: DiagramEdgeLayout; focused: boolean; revealed: boolean }, 'routed'>;
function Explanation({ data }: NodeProps<ExplanationNode>) {
  return <div className="explanation-node" title={data.label}>
    <Handle type="target" position={data.direction === 'LR' ? Position.Left : Position.Top} />
    <span className="explanation-node-number" aria-hidden="true">{String(data.ordinal).padStart(2, '0')}</span>
    <strong>{data.lines.map((line, index) => <span className="figure-label-line" key={index}>{line}</span>)}</strong>
    <Handle type="source" position={data.direction === 'LR' ? Position.Right : Position.Bottom} />
  </div>;
}
function RoutedExplanation({ id, data, markerEnd, style }: EdgeProps<ExplanationEdge>) {
  if (!data) return null;
  const { route, focused, revealed } = data, label = route.labelLayout;
  return <>
    <BaseEdge id={id} path={route.path} markerEnd={markerEnd} style={style} />
    {label && <EdgeLabelRenderer><div aria-hidden="true" data-edge-index={route.index}
      className={'figure-edge-label' + (focused ? ' is-focused' : '') + (revealed ? ' is-revealed' : ' is-pending')}
      style={{ width: label.width, height: label.height, transform: 'translate(-50%, -50%) translate(' + label.x + 'px, ' + label.y + 'px)' }}>
      {label.lines.map((line, index) => <span className="figure-label-line" key={index}>{line}</span>)}
    </div></EdgeLabelRenderer>}
  </>;
}
const nodeTypes = { explanation: Explanation };
const edgeTypes = { routed: RoutedExplanation };
const kindLabels = { claim: 'Stelling', challenge: 'Tegenvraag', example: 'Voorbeeld', action: 'Vervolgactie', hypothesis: 'Hypothese · te toetsen' };

function FitFigure({ width, height, canvasWidth, canvasHeight, maxZoom }: { width: number; height: number; canvasWidth: number; canvasHeight: number; maxZoom: number }) {
  const { viewportInitialized, setViewport } = useReactFlow();
  useEffect(() => {
    if (!viewportInitialized) return;
    const viewport = diagramViewport({ width, height }, canvasWidth, canvasHeight, maxZoom);
    if (viewport) void setViewport(viewport, { duration: 0 });
  }, [viewportInitialized, setViewport, width, height, canvasWidth, canvasHeight, maxZoom]);
  return null;
}
function DiagramZoom({ width, height }: { width: number; height: number }) {
  const { zoomIn, zoomOut, fitBounds } = useReactFlow();
  return <div className="figure-zoom nodrag nopan" role="group" aria-label="Diagramzoom">
    <button type="button" aria-label="Inzoomen" onClick={() => { void zoomIn({ duration: 0 }); }}>+</button>
    <button type="button" aria-label="Uitzoomen" onClick={() => { void zoomOut({ duration: 0 }); }}>−</button>
    <button type="button" aria-label="Hele diagram tonen" onClick={() => { void fitBounds({ x: 0, y: 0, width, height }, { padding: .035, duration: 0 }); }}>⛶</button>
  </div>;
}

/** Every focus change derives from the current spoken passage, never a decorative animation clock. */
export function DiscussionFigure({ diagram, cues, charIndex, playing = false, caption = '', note, cinema = false, expanded = false }: DiscussionFigureProps) {
  const canvas = useRef<HTMLDivElement>(null);
  const [enlarged, setEnlarged] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const expandButton = useRef<HTMLButtonElement>(null);
  const closeDiagram = () => { dialog.current?.close(); setEnlarged(false); requestAnimationFrame(() => expandButton.current?.focus()); };
  useEffect(() => { if (enlarged) dialog.current?.showModal(); else if (dialog.current?.open) { dialog.current.close(); expandButton.current?.focus(); } }, [enlarged]);
  const [size, setSize] = useState({ width: 640, height: 390 });
  const graph = useMemo(() => sanitizeDiagram(diagram), [diagram]);
  const selection = useMemo(() => selectVisualState({ diagram, cues, charIndex, caption, note }), [diagram, cues, charIndex, caption, note]);
  const layout = useMemo(() => layoutGraph(diagram, size.width, size.height), [diagram, size.width, size.height]);
  const graphKey = JSON.stringify(graph);
  const viewportKey = graphKey + ':' + size.width + ':' + size.height;
  const fittedViewport = useMemo(() => diagramViewport(layout, size.width, size.height, expanded ? 2.5 : 1.25)!, [layout, size.width, size.height, expanded]);
  const [interactiveViewport, setInteractiveViewport] = useState<{ key: string; viewport: Viewport } | null>(null);
  const viewport = expanded && interactiveViewport?.key === viewportKey ? interactiveViewport.viewport : fittedViewport;
  useLayoutEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const measure = () => {
      const rect = element.getBoundingClientRect(), width = Math.floor(rect.width), height = Math.floor(rect.height);
      if (width > 0 && height > 0) setSize(previous => previous.width === width && previous.height === height ? previous : { width, height });
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [graphKey]);
  const { nodes, edges } = useMemo(() => {
    const focus = new Set(selection.focusNodeIds), revealed = new Set(selection.revealedNodeIds);
    const nodes: ExplanationNode[] = layout.nodes.map((node, index) => ({
      id: node.id, type: 'explanation', data: { label: node.label, lines: node.lines, direction: layout.direction, ordinal: index + 1 }, position: node.position,
      width: node.width, height: node.height, style: { width: node.width, height: node.height },
      className: ['figure-node', focus.has(node.id) ? 'is-focused' : '', revealed.has(node.id) ? 'is-revealed' : 'is-pending'].filter(Boolean).join(' '),
      draggable: false, connectable: false, selectable: false,
      ariaLabel: node.label + (focus.has(node.id) ? ' — nu besproken' : ''),
    }));
    const edges: ExplanationEdge[] = layout.edges.map(edge => {
      const focused = selection.focusEdgeIndexes.includes(edge.index), seen = selection.revealedEdgeIndexes.includes(edge.index);
      return {
        id: 'edge-' + edge.index, source: edge.from, target: edge.to, type: 'routed', animated: focused,
        data: { route: edge, focused, revealed: seen },
        className: ['figure-edge', focused ? 'is-focused' : '', seen ? 'is-revealed' : 'is-pending'].filter(Boolean).join(' '),
        markerEnd: { type: MarkerType.ArrowClosed, color: focused ? '#8bedc7' : '#75988e', width: 20, height: 20 },
        style: { stroke: focused ? '#8bedc7' : '#75988e', strokeWidth: focused ? 3 : 1.8 },
      };
    });
    return { nodes, edges };
  }, [layout, selection]);
  const activeTitle = selection.cue?.title || (selection.mode === 'lexical' ? selection.title : graph.title);
  const callout = selection.cue?.title || caption.trim().slice(0, 600) || note?.text.slice(0, 600);
  const cueLabel = selection.kind ? kindLabels[selection.kind] : selection.mode === 'lexical' ? 'In deze passage' : 'Visuele toelichting';
  const sourceHint = selection.mode === 'cue' ? 'Gekoppeld aan de gesproken passage' : selection.mode === 'lexical' ? 'Accent op overeenkomende woorden' : 'AI-schets · te toetsen';
  return <figure className={'discussion-figure' + (cinema ? ' discussion-figure--cinema' : '') + (expanded ? ' discussion-figure--expanded' : '')}
    data-playing={playing} data-kind={selection.kind || 'claim'} data-cue-start={selection.cue?.start} data-visual-mode={selection.mode}>
    {!expanded && <button ref={expandButton} type="button" className="figure-expand" onClick={() => setEnlarged(true)} aria-label="Diagram vergroten">Vergroten ↗</button>}
    <figcaption className="figure-heading">
      <span className="figure-eyebrow">{cueLabel}</span>
      <strong>{activeTitle || (callout ? 'Besproken passage' : 'Wachten op de bijdrage')}</strong>
      <span className="figure-provenance">{sourceHint}{selection.mode !== 'overview' && selection.mode !== 'callout' ? ' · AI, te toetsen' : ''}</span>
    </figcaption>
    {nodes.length ? <div ref={canvas} className="figure-canvas" role="group" aria-label={'Visuele toelichting: ' + graph.title}>
      <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes} minZoom={.01} maxZoom={expanded ? 2.5 : 1.25}
        fitView={false} defaultViewport={fittedViewport} viewport={viewport}
        onViewportChange={next => {
          if (expanded) setInteractiveViewport(previous => previous?.key === viewportKey && previous.viewport.x === next.x && previous.viewport.y === next.y && previous.viewport.zoom === next.zoom ? previous : { key: viewportKey, viewport: next });
        }}
        zoomOnScroll={expanded} zoomOnPinch={expanded} zoomOnDoubleClick={expanded} panOnDrag={expanded} nodesDraggable={false}
        nodesConnectable={false} elementsSelectable={false} nodesFocusable={false} edgesFocusable={false} preventScrolling={expanded}>
        <FitFigure width={layout.width} height={layout.height} canvasWidth={size.width} canvasHeight={size.height} maxZoom={expanded ? 2.5 : 1.25} />
        {expanded && <DiagramZoom width={layout.width} height={layout.height} />}
        <Background color="#31594f" gap={28} size={1} />
      </ReactFlow>
    </div> : <div className="figure-callout" data-empty={!callout}>
      {callout ? <><span className="figure-callout-rule" aria-hidden="true" /><p>{callout}</p>
        {note?.text && note.text !== callout && <small>{note.kind === 'hypothesis' ? 'Onbevestigde hypothese: ' : 'Notitie: '}{note.text.slice(0, 500)}</small>}</>
        : <p>De toelichting verschijnt bij de gesproken bijdrage.</p>}
    </div>}
    {!!nodes.length && <details className="figure-text" key={graphKey}>
      <summary>Tekstversie</summary>
      <div className="figure-text-body"><p>{graph.title} · AI-schets, te toetsen</p>
        <ol>{graph.nodes.map(node => <li key={node.id}>{node.label}{selection.focusNodeIds.includes(node.id) ? ' — nu besproken' : ''}</li>)}</ol>
        {graph.edges.map(edge => <p key={edge.index}>{graph.nodes.find(node => node.id === edge.from)?.label} → {graph.nodes.find(node => node.id === edge.to)?.label}{edge.label ? ': ' + edge.label : ''}</p>)}
      </div>
    </details>}
    {!expanded && enlarged && createPortal(<dialog ref={dialog} className="figure-dialog" aria-label="Vergroot diagram" onCancel={event => { event.preventDefault(); closeDiagram(); }}><button type="button" className="figure-dialog-close" onClick={() => { closeDiagram(); }}>Diagram sluiten ✕</button><DiscussionFigure diagram={diagram} cues={cues} charIndex={charIndex} playing={playing} caption={caption} note={note} cinema expanded/></dialog>, document.body)}
  </figure>;
}
