import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateVisualCues, createDebateRunner } from '../server/debate.mjs';
import { createStore, exportMarkdown } from '../server/store.mjs';
import { activeCueAt, selectVisualState, sanitizeDiagram, layoutDiagram, layoutGraph, wrapDiagramLabel, estimateLabelWidth, diagramViewport } from '../stage/visualCues.ts';

const diagram = {
  title: 'Van voorwaarde naar controle',
  nodes: [{ id: 'voorwaarden', label: 'Fiscale voorwaarden' }, { id: 'bewijs', label: 'Bewijsstukken' }, { id: 'actie', label: 'Cliëntcontrole' }],
  edges: [{ from: 'voorwaarden', to: 'bewijs', label: 'onderbouwt' }, { from: 'bewijs', to: 'actie', label: 'gerichte controle' }],
};
const firstQuote = 'De fiscale voorwaarden vragen om bewijsstukken.';
const lastQuote = 'Daarna volgt een gerichte cliëntcontrole.';
const spoken = '📌 Eerst begrenzen we de vraag. ' + firstQuote + ' De uitkomst staat nog niet vast. ' + lastQuote;
const cue = (quote, overrides = {}) => ({ quote, title: 'Voorwaarden onderbouwen', kind: 'claim', nodeIds: ['voorwaarden'], edgeIndexes: [], ...overrides });

test('unique exact quotes become correct UTF-16 offsets after emoji', () => {
  const result = validateVisualCues([cue(firstQuote)], spoken, diagram);
  assert.equal(result.length, 1);
  assert.equal(result[0].start, spoken.indexOf(firstQuote));
  assert.equal(result[0].end, result[0].start + firstQuote.length);
  assert.equal(spoken.slice(result[0].start, result[0].end), firstQuote);
  assert.equal(result[0].quote, undefined);
  assert.equal(result[0].start, [...spoken.slice(0, result[0].start)].length + 1);
});

test('ambiguous, short, mismatched and unsafe cue data is dropped independently', () => {
  const repeated = firstQuote + ' ' + firstQuote;
  assert.deepEqual(validateVisualCues([cue(firstQuote)], repeated, diagram), []);
  const result = validateVisualCues([
    cue('Niet geciteerd fragment uit een andere bijdrage.'), cue('te kort'),
    cue(firstQuote, { title: '<script>unsafe</script>' }), cue(firstQuote, { kind: 'invented' }),
    cue(firstQuote, { title: 'https://not-a-label.test' }), null, 'bad-cue',
    cue(firstQuote, { nodeIds: ['voorwaarden', 'missing', '<bad>', 'voorwaarden'], edgeIndexes: [-1, 1, 999, '0', 1] }),
  ], spoken, diagram);
  assert.equal(result.length, 1);
  assert.deepEqual(result[0].nodeIds, ['voorwaarden']);
  assert.deepEqual(result[0].edgeIndexes, [1]);
  assert.deepEqual(validateVisualCues([cue(firstQuote, { nodeIds: ['missing'] })], spoken, diagram), []);
  assert.deepEqual(validateVisualCues({ quote: firstQuote }, spoken, diagram), []);
});

test('cues are bounded, sorted, non-overlapping and support a diagram-free callout', () => {
  const paragraphs = Array.from({ length: 8 }, (_, index) => 'Dit is de unieke inhoudelijke passage nummer ' + index + '.');
  const text = paragraphs.join(' ');
  const result = validateVisualCues(paragraphs.map(quote => cue(quote, { nodeIds: [] })).reverse(), text);
  assert.equal(result.length, 5);
  assert.ok(result.every((item, index) => index === 0 || item.start >= result[index - 1].end));
  assert.equal(result[0].start, 0);
  const overlaps = validateVisualCues([cue(firstQuote), cue(firstQuote + ' De uitkomst staat nog niet vast.')], spoken, diagram);
  assert.equal(overlaps.length, 1);
  assert.equal(spoken.slice(overlaps[0].start, overlaps[0].end), firstQuote);
  const noDiagram = validateVisualCues([cue(lastQuote, { nodeIds: [], kind: 'action' })], spoken);
  assert.equal(noDiagram.length, 1);
});

test('current audio position selects exact spans and does not retain a previous cue across gaps', () => {
  const cues = validateVisualCues([cue(firstQuote), cue(lastQuote, { nodeIds: ['actie'], kind: 'action' })], spoken, diagram);
  assert.equal(activeCueAt(cues, cues[0].start - 1), null);
  assert.equal(activeCueAt(cues, cues[0].start), cues[0]);
  assert.equal(activeCueAt(cues, cues[0].end - 1), cues[0]);
  assert.equal(activeCueAt(cues, cues[0].end), null);
  assert.equal(activeCueAt(cues, cues[1].start), cues[1]);
  assert.equal(activeCueAt(cues, NaN), null);
  assert.equal(activeCueAt(cues, -1), null);
  assert.equal(activeCueAt(cues, undefined), null);
  const first = selectVisualState({ diagram, cues, charIndex: cues[0].start });
  assert.deepEqual(first.focusNodeIds, ['voorwaarden']);
  assert.deepEqual(first.revealedNodeIds, ['voorwaarden']);
  const later = selectVisualState({ diagram, cues, charIndex: cues[1].start });
  assert.deepEqual(later.focusNodeIds, ['actie']);
  assert.deepEqual(later.revealedNodeIds, ['voorwaarden', 'actie']);
});

test('edge cues reveal only their validated relation and old records use actual caption terms', () => {
  const cues = validateVisualCues([cue(firstQuote, { nodeIds: [], edgeIndexes: [0] })], spoken, diagram);
  const state = selectVisualState({ diagram, cues, charIndex: cues[0].start });
  assert.deepEqual(state.focusNodeIds, ['voorwaarden', 'bewijs']);
  assert.deepEqual(state.focusEdgeIndexes, [0]);
  const fallback = selectVisualState({ diagram, caption: 'Nu kijken we naar de bewijsstukken.', note: { kind: 'insight', text: 'Cliëntcontrole volgt later.' } });
  assert.equal(fallback.mode, 'lexical');
  assert.deepEqual(fallback.focusNodeIds, ['bewijs']);
  assert.deepEqual(fallback.focusEdgeIndexes, []);
  const unrelated = selectVisualState({ diagram, caption: 'Dit is een andere passage zonder overeenkomst.' });
  assert.equal(unrelated.mode, 'overview');
  assert.deepEqual(unrelated.focusNodeIds, []);
  const noPriorFigure = selectVisualState({ caption: 'Een passage uit de volgende bijdrage.', note: { kind: 'question', text: 'Wat moeten we controleren?' } });
  assert.equal(noPriorFigure.mode, 'callout');
  assert.deepEqual(noPriorFigure.focusNodeIds, []);
  assert.deepEqual(noPriorFigure.revealedNodeIds, []);
});

test('lexical fallback recognizes Dutch accents and tax acronyms without random focus', () => {
  const graph = { title: 'Btw-toets', nodes: [{ id: 'btw', label: 'BTW' }, { id: 'client', label: 'Cliëntcontrole' }, { id: 'geen', label: 'De vraag' }], edges: [] };
  const result = selectVisualState({ diagram: graph, caption: 'Btw en clientcontrole zijn relevant.' });
  assert.deepEqual(result.focusNodeIds, ['btw', 'client']);
  assert.deepEqual(selectVisualState({ diagram: graph, caption: 'Hier wordt de vraag gesteld.' }).focusNodeIds, []);
  assert.deepEqual(selectVisualState({ diagram: graph }), selectVisualState({ diagram: graph }));
});

test('safe graph keeps original edge indexes and readable deterministic topology', () => {
  const graph = { ...diagram, edges: [{ from: 'missing', to: 'bewijs' }, ...diagram.edges] };
  assert.deepEqual(sanitizeDiagram(graph).edges.map(edge => edge.index), [1, 2]);
  const layout = layoutDiagram(diagram, 680);
  assert.equal(layout.length, 3);
  assert.ok(layout[0].position.y < layout[1].position.y);
  assert.ok(layout[1].position.y < layout[2].position.y);
  assert.ok(layout.every(node => node.width >= 160 && node.height >= 100));
  const cycle = { title: 'Terugkoppeling', nodes: diagram.nodes, edges: [{ from: 'voorwaarden', to: 'bewijs' }, { from: 'bewijs', to: 'voorwaarden' }] };
  assert.deepEqual(layoutDiagram(cycle, 390), layoutDiagram(cycle, 390));
  assert.equal(layoutDiagram(cycle, 390).length, 3);
  assert.deepEqual(layoutDiagram(undefined), []);
});

test('pause freezes CSS animation and reduced-motion retains a static focus', () => {
  const css = readFileSync(new URL('../stage/figure.css', import.meta.url), 'utf8');
  assert.match(css, /\[data-playing=false\][^{]*\{animation-play-state:paused!important/);
  assert.match(css, /prefers-reduced-motion:reduce/);
  assert.match(css, /animation:none!important;transition:none!important/);
  assert.match(css, /figure-edge\.is-focused/);
});

test('runner persists validated cue fixtures and drops invalid extras without losing dialogue', async t => {
  const store = createStore({ filename: ':memory:' });
  const topic = { id: 'topic', title: 'Fiscale voorwaarden', summary: 'Te controleren voorwaarden.', category: 'Btw', date: null, sourceUrl: null, sourceLabel: 'Fixture', questions: [], followUps: [], tags: [] };
  const session = store.createSession(topic);
  const runner = createDebateRunner({ store, integrations: {
    getEvidence: async () => [],
    generateJson: async ({ system }) => system.includes('Maak als voorzitter een evenwichtige synthese')
      ? { summary: 'Broncontrole blijft nodig.', agreements: [], disagreements: [], openQuestions: [], hypotheses: [], actions: [] }
      : { text: spoken, citationIds: [], diagram, visualCues: [cue(firstQuote), cue('Dit staat niet in de gesproken bijdrage.')], note: { kind: 'question', text: 'Welke bewijsstukken ontbreken?' } },
  } });
  t.after(async () => { await runner.close(); store.close(); });
  runner.start(session.id);
  await runner.waitForIdle(session.id);
  const saved = store.getSession(session.id);
  assert.equal(saved.runStatus, 'completed');
  assert.equal(saved.turns.length, 6);
  assert.ok(saved.turns.every(turn => turn.visualCues.length === 1 && turn.text === spoken));
  assert.equal(saved.turns[0].visualCues[0].start, spoken.indexOf(firstQuote));
  const exported = exportMarkdown(saved);
  assert.match(exported, /Visueel accent/);
  assert.match(exported, /Voorwaarden onderbouwen/);
  assert.ok(exported.includes(firstQuote.replace('.', '\\.')));
});

const screenshotDiagram = {
  title: 'Alternatieve kwalificatie',
  nodes: ['BIV', 'Art. 3.101/3.104 Wet IB 2001', 'Inhouding/uitvoering', 'Periodieke uitkering', 'Immateriëleschadevergoeding', 'Aangifte/bezwaar'].map((label, index) => ({ id: 'n' + index, label })),
  edges: [
    { from: 'n0', to: 'n1', label: 'toetsing' }, { from: 'n1', to: 'n2', label: 'inhouding' },
    { from: 'n0', to: 'n3', label: 'mogelijke kwalificatie' }, { from: 'n0', to: 'n4', label: 'alternatief' },
    { from: 'n2', to: 'n5', label: 'uitvoering' }, { from: 'n3', to: 'n5', label: 'fiscale gevolgen' },
    { from: 'n4', to: 'n5', label: 'fiscale gevolgen' },
  ],
};
const nodeBox = node => ({ x: node.position.x, y: node.position.y, width: node.width, height: node.height });
const labelBox = label => ({ x: label.x - label.width / 2, y: label.y - label.height / 2, width: label.width, height: label.height });
function overlaps(a, b) {
  return a.x < b.x + b.width - .01 && a.x + a.width > b.x + .01 && a.y < b.y + b.height - .01 && a.y + a.height > b.y + .01;
}
function crossesBox(a, b, box) {
  let low = 0, high = 1;
  for (const [axis, size] of [['x', 'width'], ['y', 'height']]) {
    const delta = b[axis] - a[axis], min = box[axis] + .1, max = box[axis] + box[size] - .1;
    if (Math.abs(delta) < .001) { if (a[axis] <= min || a[axis] >= max) return false; continue; }
    const limits = [(min - a[axis]) / delta, (max - a[axis]) / delta].sort((x, y) => x - y);
    low = Math.max(low, limits[0]); high = Math.min(high, limits[1]);
    if (high <= low) return false;
  }
  return high > low && high > 0 && low < 1;
}
function assertClearLayout(graph, width, height) {
  const layout = layoutGraph(graph, width, height);
  const rectangles = [...layout.nodes.map(node => ({ ...nodeBox(node), id: node.id })),
    ...layout.edges.filter(edge => edge.labelLayout).map(edge => ({ ...labelBox(edge.labelLayout), id: 'edge-' + edge.index }))];
  for (let first = 0; first < rectangles.length; first += 1) {
    const a = rectangles[first];
    assert.ok(a.x >= 0 && a.y >= 0 && a.x + a.width <= layout.width + .01 && a.y + a.height <= layout.height + .01, a.id + ' stays in fitted bounds');
    for (const b of rectangles.slice(first + 1)) assert.equal(overlaps(a, b), false, a.id + ' overlaps ' + b.id);
  }
  for (const edge of layout.edges) {
    assert.ok(edge.points.length >= 2); assert.ok(edge.points.every(point => Number.isFinite(point.x) && Number.isFinite(point.y)));
    assert.ok(edge.path.startsWith('M '));
    for (let point = 1; point < edge.points.length; point += 1) {
      for (const node of layout.nodes.filter(node => ![edge.from, edge.to].includes(node.id))) {
        assert.equal(crossesBox(edge.points[point - 1], edge.points[point], nodeBox(node)), false, 'edge ' + edge.index + ' crosses unrelated node ' + node.id);
      }
      for (const other of layout.edges.filter(other => other.index !== edge.index && other.labelLayout)) {
        assert.equal(crossesBox(edge.points[point - 1], edge.points[point], labelBox(other.labelLayout)), false, 'edge ' + edge.index + ' crosses label ' + other.index);
      }
    }
  }
  return layout;
}

test('screenshot regression has disjoint nodes, labels and routes outside unrelated content', () => {
  for (const [width, height] of [[390, 300], [1100, 390], [1400, 800]]) assertClearLayout(screenshotDiagram, width, height);
});

test('natural wrapping preserves Dutch compounds and breaks at slash boundaries', () => {
  assert.deepEqual(wrapDiagramLabel('Inhouding/uitvoering', 160).lines, ['Inhouding/', 'uitvoering']);
  const compound = 'Immateriëleschadevergoeding';
  assert.deepEqual(wrapDiagramLabel(compound, 160).lines, [compound]);
  const layout = layoutGraph(screenshotDiagram, 1100, 390);
  const node = layout.nodes.find(node => node.label === compound);
  assert.ok(node.width >= estimateLabelWidth(compound) + 40);
  for (const node of layout.nodes) {
    assert.equal(node.lines.join('').replace(/\s/g, ''), node.label.replace(/\s/g, ''));
    assert.ok(node.height >= node.lines.length * 29 + 38);
  }
});

test('parallel relations and cyclic feedback remain distinct and collision-free', () => {
  const graph = { title: 'Wederzijdse toets', nodes: [{ id: 'a', label: 'Feitenonderzoek' }, { id: 'b', label: 'Vaktechnische beoordeling' }, { id: 'c', label: 'Cliëntadvies' }], edges: [
    { from: 'a', to: 'b', label: 'onderbouwt' }, { from: 'a', to: 'b', label: 'toetst voorwaarden' },
    { from: 'b', to: 'a', label: 'aanvullende vraag' }, { from: 'b', to: 'c', label: 'vertaalt naar advies' },
  ] };
  const layout = assertClearLayout(graph, 1000, 650);
  assert.deepEqual(layout.edges.map(edge => edge.index), [0, 1, 2, 3]);
  assert.equal(new Set(layout.edges.map(edge => edge.path)).size, 4);
  assert.deepEqual(layoutGraph(graph, 1000, 650), layout);
});

test('fan-out and disconnected graphs keep every node and label independently readable', () => {
  const fan = { title: 'Segmenten', nodes: Array.from({ length: 6 }, (_, index) => ({ id: 'n' + index, label: 'Cliëntsegment ' + index })),
    edges: Array.from({ length: 5 }, (_, index) => ({ from: 'n0', to: 'n' + (index + 1), label: 'afzonderlijke controle ' + (index + 1) })) };
  assertClearLayout(fan, 900, 500);
  const separate = assertClearLayout({ ...fan, edges: [] }, 390, 500);
  assert.equal(separate.nodes.length, 6); assert.equal(separate.edges.length, 0);
  assert.deepEqual(layoutGraph(undefined).nodes, []);
});

test('routed edge indexes and cue references survive invalid relationship filtering', () => {
  const graph = { ...diagram, edges: [{ from: 'unknown', to: 'bewijs', label: 'invalid' }, ...diagram.edges] };
  const layout = layoutGraph(graph);
  assert.deepEqual(layout.edges.map(edge => edge.index), [1, 2]);
  const state = selectVisualState({ diagram: graph, cues: [{ start: 0, end: 20, title: 'Controle', kind: 'claim', nodeIds: [], edgeIndexes: [2] }], charIndex: 4 });
  assert.deepEqual(state.focusEdgeIndexes, [2]);
  assert.equal(layout.edges.find(edge => edge.index === 2).from, 'bewijs');
});

test('renderer fits routes and keeps natural labels, text alternative and expanded zoom', () => {
  const css = readFileSync(new URL('../stage/figure.css', import.meta.url), 'utf8');
  const renderer = readFileSync(new URL('../stage/DiscussionFigure.tsx', import.meta.url), 'utf8');
  const nodeStyle = css.match(/\.explanation-node>strong\{([^}]+)\}/)[1];
  assert.match(nodeStyle, /overflow-wrap:normal/); assert.doesNotMatch(nodeStyle, /line-clamp|overflow:hidden|anywhere/);
  assert.match(css, /\.figure-label-line\{display:block;white-space:pre\}/);
  assert.match(renderer, /path=\{route.path\}/); assert.match(renderer, /fitBounds/);
  assert.match(renderer, /zoomOnScroll=\{expanded\}/); assert.match(renderer, /aria-label="Hele diagram tonen"/);
  assert.match(renderer, /aria-label="Vergroot diagram"/); assert.match(renderer, /expandButton.current\?\.focus/);
  assert.match(renderer, /<summary>Tekstversie<\/summary>/);
});

test('measured main and expanded viewports contain every node and edge label after fitting', () => {
  for (const [width, height, maxZoom] of [[1007, 513, 1.25], [1444, 780, 2.5], [334, 220, 1.25]]) {
    const layout = layoutGraph(screenshotDiagram, width, height);
    const viewport = diagramViewport(layout, width, height, maxZoom);
    assert.ok(viewport && viewport.zoom > 0 && viewport.zoom <= maxZoom);
    const boxes = [...layout.nodes.map(nodeBox), ...layout.edges.filter(edge => edge.labelLayout).map(edge => labelBox(edge.labelLayout))];
    for (const box of boxes) {
      const left = viewport.x + box.x * viewport.zoom, top = viewport.y + box.y * viewport.zoom;
      assert.ok(left >= 0 && top >= 0);
      assert.ok(left + box.width * viewport.zoom <= width);
      assert.ok(top + box.height * viewport.zoom <= height, 'bottom nodes must fit the actual canvas height');
    }
  }
  assert.equal(diagramViewport({ width: 1000, height: 800 }, 0, 0), null);
  assert.equal(diagramViewport({ width: 1000, height: 800 }, 600, NaN), null);
  const narrow = diagramViewport({ width: 1000, height: 800 }, 1007, 513);
  assert.ok(narrow.zoom < 1, 'main-view regression must not retain the identity zoom');
});

test('viewport is controlled from measured canvas dimensions rather than a stale initialization flag', () => {
  const renderer = readFileSync(new URL('../stage/DiscussionFigure.tsx', import.meta.url), 'utf8');
  assert.match(renderer, /useLayoutEffect/);
  assert.match(renderer, /element.getBoundingClientRect\(\)/);
  assert.match(renderer, /new ResizeObserver\(measure\)/);
  assert.match(renderer, /diagramViewport\(layout, size.width, size.height/);
  assert.match(renderer, /defaultViewport=\{fittedViewport\} viewport=\{viewport\}/);
  assert.match(renderer, /fitView=\{false\}/);
  assert.match(renderer, /onViewportChange/);
  assert.match(renderer, /canvasWidth=\{size.width\} canvasHeight=\{size.height\}/);
  assert.match(renderer, /if \(!viewportInitialized\) return/);
  assert.doesNotMatch(renderer, /useStore|useNodesInitialized/);
});
