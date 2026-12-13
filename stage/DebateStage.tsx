import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { CAST, createAgent, createRoom, type AgentId } from './agentAssets';
import './stage.css';

export interface DebateStageProps {
  compact?: boolean;
  cinema?: boolean;
  playbackPaused?: boolean;
  caption?: string;
  captionAgent?: AgentId | null;
  activeAgent?: AgentId | null;
  thinkingAgent?: AgentId | null;
  running: boolean;
  turnCount: number;
  reviewed: boolean;
  sourceCount: number;
}

export function DebateStage(props: DebateStageProps) {
  const host = useRef<HTMLDivElement>(null);
  const current = useRef(props);
  const [available, setAvailable] = useState(true);
  const [focused, setFocused] = useState<AgentId | null>(null);
  const focus = useRef(focused);
  current.current = props; focus.current = focused;
  useEffect(() => {
    const container = host.current;
    if (!container) return;
    let renderer: THREE.WebGLRenderer;
    try { renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'low-power' }); }
    catch { setAvailable(false); return; }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.75));
    renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = props.cinema ? 1.25 : 1.05;
    renderer.setClearColor('#f0f2e9', 0);
    renderer.domElement.setAttribute('aria-hidden', 'true');
    container.appendChild(renderer.domElement);
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(33, 1, .1, 50);
    camera.position.set(0, 3.9, 7.8); camera.lookAt(0, .83, 0);
    scene.add(new THREE.HemisphereLight('#fffcf2', props.cinema ? '#345e63' : '#acc7c0', 1.9));
    const sun = new THREE.DirectionalLight('#fff2d8', 3.2); sun.position.set(-3, 7, 5); sun.castShadow = true;
    sun.shadow.mapSize.set(1024, 1024); sun.shadow.camera.left = -5; sun.shadow.camera.right = 5; sun.shadow.camera.top = 5; sun.shadow.camera.bottom = -5; sun.shadow.bias = -.001;
    scene.add(sun);
    const fill = new THREE.DirectionalLight('#c5e9f1', 1); fill.position.set(4, 3, -2); scene.add(fill);
    const room = createRoom(!!props.cinema); if (props.cinema) room.scale.x = .9; scene.add(room);
    const agents = CAST.map(createAgent); agents.forEach(agent => { if (props.cinema) agent.root.position.x *= .9; scene.add(agent.root); });
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(100,100), new THREE.ShadowMaterial({opacity:.1}));
    ground.rotation.x = -Math.PI / 2; ground.position.y = -.185; ground.receiveShadow = true; scene.add(ground);
    const resize = () => {
      const width = container.clientWidth, height = container.clientHeight;
      if (!width || !height) return;
      renderer.setSize(width, height); camera.aspect = width / height;
      camera.position.z = props.cinema ? Math.max(6.8, 10.6 / Math.max(.7, camera.aspect)) : camera.aspect < 1.5 ? 7.8 + (1.5 - camera.aspect) * 4 : 7.8;
      if (props.cinema) { camera.position.y = 1.0 + camera.position.z * .32; camera.lookAt(0, 1.04, 0); }
      camera.updateProjectionMatrix();
    };
    const observer = new ResizeObserver(resize); observer.observe(container); resize();
    let frame = 0, last = 0, elapsed = 0, visible = true;
    const visibility = new IntersectionObserver(([entry]) => {visible = entry.isIntersecting;}); visibility.observe(container);
    const render = (now: number) => {
      frame = requestAnimationFrame(render);
      if (now - last < 40 || document.hidden || !visible) return;
      const delta = Math.min((now - last) / 1000, .1); last = now;
      elapsed += delta;
      const state = current.current;
      for (let index = 0; index < agents.length; index++) {
        const agent = agents[index], speaking = state.activeAgent === agent.id, thinking = state.running && state.thinkingAgent === agent.id;
        const emphasis = speaking || thinking || focus.current === agent.id;
        const animate = true;
        const activeIndex = CAST.findIndex(item => item.id === state.activeAgent);
        const gaze = activeIndex < 0 || speaking ? 0 : Math.sign(activeIndex - index);
        const blinkTime = (elapsed + index * 1.37) % (4.6 + index * .37);
        const blink = animate && blinkTime < .16 ? Math.max(.06, Math.abs(blinkTime - .08) / .08) : 1;
        agent.eyes.forEach(eye => { eye.scale.y = blink; });
        agent.pupils.forEach(pupil => { pupil.position.x = gaze * .012; });
        agent.brows.forEach((brow, side) => { brow.position.y = .13 + (speaking && animate ? .012 * Math.sin(elapsed * 2.8 + side) : thinking ? .012 : 0); });
        if (animate) agent.head.rotation.y += ((gaze ? gaze * .14 : speaking ? 0 : Math.sin(elapsed * .48 + index) * .075) - agent.head.rotation.y) * Math.min(1, delta * 5);
        agent.head.rotation.z = animate ? Math.sin(elapsed * (speaking ? 3.2 : 1.1) + index * 2) * (speaking ? .045 : .028) : 0;
        agent.head.rotation.x = animate ? (speaking ? Math.sin(elapsed * 4) * .035 : Math.sin(elapsed * 1.35 + index * 1.7) * .035) : 0;
        const syllable = Math.abs(Math.sin(elapsed * 11) * Math.cos(elapsed * 3.7));
        agent.mouth.scale.y = speaking && animate ? .022 + syllable * .045 : .014;
        agent.mouth.scale.x = speaking && animate ? .065 + (1 - syllable) * .018 : .076;
        agent.teeth.visible = speaking && animate && syllable > .3;
        agent.torso.position.y = 1.02 + (animate ? Math.sin(elapsed * 1.6 + index) * .012 : 0);
        const gesture = speaking && animate ? .3 + Math.sin(elapsed * 2.7) * .13 : 0;
        agent.arms[1].rotation.z = .15 + gesture;
        agent.arms[1].rotation.x = speaking && animate ? -.55 + Math.sin(elapsed * 2) * .1 : animate ? -.07 + Math.sin(elapsed * 1.15 + index) * .065 : 0;
        agent.arms[0].rotation.z = -.15 - (speaking && animate && agent.id === 'challenger' ? gesture * .65 : 0);
        agent.arms[0].rotation.x = speaking && animate && agent.id === 'practitioner' ? -.35 : 0;
        agent.ringMat.emissiveIntensity = emphasis ? .85 : .05;
        agent.ring.scale.setScalar(emphasis && animate ? 1.06 + Math.sin(elapsed * 3) * .05 : 1);
        agent.root.position.y = emphasis && animate ? Math.sin(elapsed * 2) * .012 : 0;
      }
      renderer.render(scene, camera);
    };
    frame = requestAnimationFrame(render);
    const lost = (event: Event) => {event.preventDefault(); setAvailable(false); cancelAnimationFrame(frame);};
    renderer.domElement.addEventListener('webglcontextlost', lost);
    return () => {
      cancelAnimationFrame(frame); observer.disconnect(); visibility.disconnect();
      renderer.domElement.removeEventListener('webglcontextlost', lost);
      const materials = new Set<THREE.Material>(); const geometries = new Set<THREE.BufferGeometry>();
      scene.traverse(item => { if (item instanceof THREE.Mesh) { geometries.add(item.geometry); (Array.isArray(item.material) ? item.material : [item.material]).forEach(mat => materials.add(mat)); } });
      geometries.forEach(geometry => geometry.dispose()); materials.forEach(mat => mat.dispose());
      renderer.dispose(); renderer.forceContextLoss(); renderer.domElement.remove();
    };
  }, [props.cinema]);

  const speaker = CAST.find(agent => agent.id === props.activeAgent);
  const captionSpeaker = CAST.find(agent => agent.id === (props.captionAgent || props.activeAgent));
  const captionAnchor = { chair: 27, analyst: 42, challenger: 58, practitioner: 73 }[captionSpeaker?.id || 'chair'];
  const inspected = CAST.find(agent => agent.id === focused);
  const milestones = [
    {done: props.sourceCount > 0, label: 'Bronnen gekoppeld', count: props.sourceCount},
    {done: props.turnCount >= 4, label: 'Perspectieven gedeeld', count: Math.min(props.turnCount, 4) + '/4'},
    {done: props.reviewed, label: 'Menselijke review', count: props.reviewed ? '✓' : '3'},
  ];
  return <section className={"debate-stage" + (props.compact || props.cinema ? " stage-compact" : "") + (props.cinema ? " stage-cinema" : "")} aria-label="Interactieve VTO-ronde tafel" data-motion="automatic">
    <div className="stage-topline"><span><i className={props.running || speaker ? 'stage-live live' : 'stage-live'} />{speaker ? speaker.name + ' spreekt' : props.running ? 'De tafel denkt mee' : 'De VTO-ronde tafel'}</span></div>
    <div className="stage-scene"><div className="stage-canvas" ref={host} role="img" aria-label="Vier originele 3D AI-personages rond een vergadertafel: Noor, Daan, Eva en Sam.">{!available && <div className="stage-fallback"><span>✦</span>De tafel is klaar.<small>3D is niet beschikbaar in deze browser. Het overleg werkt gewoon door.</small></div>}</div>
      {props.caption && captionSpeaker && <div className="speaker-caption" role="region" aria-label="Ondertiteling" style={{'--caption-color': captionSpeaker.color, '--caption-anchor': captionAnchor + '%'} as React.CSSProperties}><span className="caption-speaker"><i/>{captionSpeaker.name}<span>{captionSpeaker.role}</span></span><p key={props.caption}>{props.caption}</p></div>}
    </div>
    <div className="stage-cast" aria-label="De vier AI-perspectieven">{CAST.map(agent => <button key={agent.id} type="button" className={'stage-agent ' + (props.activeAgent === agent.id ? 'is-speaking' : '')} aria-pressed={focused === agent.id} onClick={() => setFocused(focused === agent.id ? null : agent.id)} style={{'--agent-color':agent.color} as React.CSSProperties}><span className="stage-agent-dot">{agent.name.slice(0,1)}</span><span><strong>{agent.name}</strong><small>{agent.role}</small></span>{props.activeAgent === agent.id && <span className="stage-equalizer" aria-label="Spreekt"><i/><i/><i/></span>}</button>)}</div>
    <div className="stage-caption" aria-live="polite">{inspected ? {chair:'Noor bewaakt de vraag en brengt de perspectieven samen.',analyst:'Daan legt de fiscale grondslag en bronnen op tafel.',challenger:'Eva test aannames en maakt onzekerheden zichtbaar.',practitioner:'Sam vertaalt de discussie naar vragen voor de praktijk.'}[inspected.id] : 'Vier AI-perspectieven. Eén goed voorbereid overleg.'}</div>
    <div className="stage-milestones" aria-label="Voortgang van het overleg">{milestones.map((milestone,index) => <div key={milestone.label} className={milestone.done ? 'milestone achieved' : 'milestone'}><span className="milestone-seal">{milestone.done ? '✓' : index + 1}</span><span>{milestone.label}<small>{index < 2 ? milestone.count : 'Door een vakgenoot'}</small></span></div>)}</div>
    <span className="stage-disclosure">AI-personages, geen echte Company-medewerkers. Animatie is illustratief; geen score voor fiscale juistheid.</span>
  </section>;
}
