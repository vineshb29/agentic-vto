import * as THREE from 'three';

export type AgentId = 'chair' | 'analyst' | 'challenger' | 'practitioner';
export const CAST = [
  { id: 'chair', name: 'Noor', role: 'Voorzitter', color: '#8971c2', skin: '#c58b65', hair: '#332a3e', x: -2.22, z: -.35, yaw: .3 },
  { id: 'analyst', name: 'Daan', role: 'Fiscalist', color: '#5296bd', skin: '#edbf9a', hair: '#4e392e', x: -.77, z: -.95, yaw: .1 },
  { id: 'challenger', name: 'Eva', role: 'Tegendenker', color: '#e6a15d', skin: '#f2c6a8', hair: '#934b33', x: .77, z: -.95, yaw: -.1 },
  { id: 'practitioner', name: 'Sam', role: 'Praktijk', color: '#55a995', skin: '#895b43', hair: '#292c30', x: 2.22, z: -.35, yaw: -.3 },
] as const;

type Material = THREE.MeshStandardMaterial;
const material = (color: string, roughness = .72) => new THREE.MeshStandardMaterial({ color, roughness });
function mesh(geometry: THREE.BufferGeometry, mat: Material, position: [number, number, number], parent: THREE.Object3D) {
  const item = new THREE.Mesh(geometry, mat);
  item.position.set(...position); item.castShadow = true; item.receiveShadow = true; parent.add(item); return item;
}
function sphere(parent: THREE.Object3D, mat: Material, pos: [number, number, number], scale: [number, number, number]) {
  const small = Math.max(...scale) < .085;
  const item = mesh(new THREE.SphereGeometry(1, small ? 12 : 24, small ? 8 : 16), mat, pos, parent); item.scale.set(...scale); return item;
}
function box(parent: THREE.Object3D, mat: Material, pos: [number, number, number], size: [number, number, number]) {
  return mesh(new THREE.BoxGeometry(...size), mat, pos, parent);
}

/** Original procedural character assets: no downloaded models or textures. */
export function createAgent(spec: typeof CAST[number]) {
  const root = new THREE.Group(); root.position.set(spec.x, 0, spec.z); root.rotation.y = spec.yaw;
  const shirt = material(spec.color), skin = material(spec.skin, .8), hair = material(spec.hair, .58);
  const tailoring = material(new THREE.Color(spec.color).multiplyScalar(.7).getStyle());
  const ink = material('#253447'), white = material('#fffaf0'), trouser = material('#354456');
  const chair = material('#e0ded5');
  box(root, chair, [0, .64, -.08], [.7, .12, .58]);
  box(root, chair, [0, 1.02, -.29], [.68, .67, .12]);
  for (const x of [-.23, .23]) { box(root, ink, [x, .3, -.22], [.055, .6, .055]); }
  const torso = sphere(root, shirt, [0, 1.02, 0], [.36, .44, .26]);
  if (spec.id === 'chair' || spec.id === 'challenger') {
    sphere(root, white, [0, 1.29, .195], [.115, .15, .045]);
    for (const side of [-1, 1]) {
      const lapel = box(root, tailoring, [side * .095, 1.27, .237], [.1, .24, .025]); lapel.rotation.z = side * -.28;
    }
    for (const y of [.89, 1.04]) sphere(root, material('#dab975', .36), [.055, y, .263], [.017, .017, .009]);
  } else {
    for (const side of [-1, 1]) { const collar = box(root, white, [side * .068, 1.4, .144], [.1, .11, .022]); collar.rotation.z = side * -.4; }
    if (spec.id === 'analyst') for (const y of [.93, 1.08, 1.21]) sphere(root, white, [0, y, .263], [.011, .011, .009]);
    else box(root, tailoring, [0, .84, .224], [.38, .035, .026]);
  }
  const pin = box(root, material('#dfc483', .35), [-.2, 1.22, .237], [.055, .022, .01]); pin.rotation.z = .2;
  for (const x of [-.17, .17]) {
    sphere(root, trouser, [x, .47, .18], [.13, .34, .14]);
    sphere(root, ink, [x, .15, .26], [.14, .09, .24]);
  }
  mesh(new THREE.CylinderGeometry(.115, .13, .23, 18), skin, [0, 1.47, 0], root);
  const head = new THREE.Group(); head.position.y = 1.79; root.add(head);
  sphere(head, skin, [0, 0, 0], [.32, .36, .29]);
  for (const x of [-.31, .31]) sphere(head, skin, [x, -.025, 0], [.065, .09, .06]);
  sphere(head, hair, [0, .18, -.045], [.335, .21, .285]);
  if (spec.id === 'chair') {
    sphere(head, hair, [.06, .39, -.12], [.19, .18, .18]);
    for (const x of [-.24, .24]) sphere(head, hair, [x, .13, -.025], [.095, .18, .22]);
    for (const x of [-.32, .32]) sphere(head, material('#e0b960'), [x, -.095, .04], [.035, .048, .024]);
  } else if (spec.id === 'challenger') {
    for (const x of [-.28, .28]) sphere(head, hair, [x, .02, -.05], [.1, .27, .23]);
    sphere(head, hair, [-.11, .23, .13], [.23, .12, .18]);
  } else if (spec.id === 'practitioner') {
    for (let i = 0; i < 7; i++) {
      const a = i / 7 * Math.PI * 2;
      sphere(head, hair, [Math.cos(a) * .22, .28 + (i % 2) * .035, Math.sin(a) * .16], [.13, .125, .13]);
    }
  } else {
    const quiff = sphere(head, hair, [-.05, .28, .08], [.28, .13, .21]); quiff.rotation.z = -.2;
  }
  const eyes: THREE.Group[] = [], pupils: THREE.Mesh[] = [], brows: THREE.Mesh[] = [];
  const iris = material(spec.id === 'analyst' ? '#527e91' : spec.id === 'challenger' ? '#7c8452' : '#795543');
  for (const x of [-.12, .12]) {
    const eye = new THREE.Group(); eye.position.set(x, .015, .263); head.add(eye); eyes.push(eye);
    sphere(eye, white, [0, 0, 0], [.076, .081, .026]);
    sphere(eye, iris, [0, -.002, .022], [.042, .055, .012]);
    const pupil = sphere(eye, ink, [0, -.002, .035], [.024, .039, .01]); pupils.push(pupil);
    sphere(eye, white, [-.011, .018, .043], [.012, .014, .006]);
    const brow = box(head, hair, [x, .13, .258], [.105, .025, .027]); brow.rotation.z = x < 0 ? .1 : -.1; brows.push(brow);
    if (spec.id === 'analyst') {
      const glasses = mesh(new THREE.TorusGeometry(.091, .012, 8, 24), ink, [x, .015, .291], head);
      glasses.scale.y = .9;
    }
  }
  if (spec.id === 'analyst') box(head, ink, [0, .025, .3], [.06, .015, .015]);
  sphere(head, skin, [0, -.04, .298], [.048, .058, .05]);
  const mouth = sphere(head, material('#743f3d'), [0, -.155, .257], [.076, .014, .026]);
  const teeth = box(head, white, [0, -.132, .28], [.09, .016, .009]); teeth.visible = false;
  for (const x of [-.22, .22]) sphere(head, material(spec.id === 'practitioner' ? '#98664e' : '#d7967a'), [x, -.105, .215], [.052, .023, .015]);
  const arms: THREE.Group[] = [];
  for (const side of [-1, 1]) {
    const arm = new THREE.Group(); arm.position.set(side * .32, 1.2, .03); arm.rotation.z = side * .15; root.add(arm);
    sphere(arm, shirt, [side * .04, -.13, 0], [.115, .23, .13]);
    box(arm, white, [side * .055, -.285, .03], [.14, .045, .11]);
    sphere(arm, skin, [side * .06, -.37, .065], [.078, .105, .057]);
    sphere(arm, skin, [side * -.013, -.35, .098], [.037, .06, .037]);
    for (let finger = 0; finger < 3; finger++) sphere(arm, skin, [side * .02 + finger * .028, -.445, .07], [.018, .045, .025]);
    arms.push(arm);
  }
  const ringMat = material(spec.color); ringMat.emissive.set(spec.color); ringMat.emissiveIntensity = .15;
  const ring = mesh(new THREE.TorusGeometry(.51, .025, 8, 64), ringMat, [0, .03, 0], root); ring.rotation.x = -Math.PI / 2;
  return {root, torso, head, eyes, pupils, brows, mouth, teeth, arms, ring, ringMat, id:spec.id};
}

export function createRoom(cinema = false) {
  const root = new THREE.Group();
  const warm = material(cinema ? '#193d3d' : '#efede3'), teal = material('#306c66'), edge = material(cinema ? '#4f8878' : '#a8c8b9'), wood = material('#bca47d', .48);
  const plinth = mesh(new THREE.CylinderGeometry(3.55, 3.65, .15, 80), warm, [0, -.105, 0], root); plinth.scale.z = .68;
  const table = mesh(new THREE.CylinderGeometry(1, 1, .13, 72), teal, [0, .94, .62], root); table.scale.set(2.45, 1, .86);
  const rim = mesh(new THREE.CylinderGeometry(1, 1, .035, 72), edge, [0, 1.014, .62], root); rim.scale.set(2.43, 1, .845);
  mesh(new THREE.CylinderGeometry(.23, .42, .88, 32), wood, [0, .45, .62], root);
  for (const x of [-1.2, 1.2]) {
    const paper = box(root, material('#fffef5'), [x, 1.043, .53], [.38, .012, .29]); paper.rotation.y = x * .2;
    for (let i = 0; i < 3; i++) box(root, material('#b6c8bc'), [x, 1.053, .47 + i * .047], [.22, .004, .01]);
    const mug = mesh(new THREE.CylinderGeometry(.075, .075, .13, 20), material(x < 0 ? '#d2bbeb' : '#efbc7e'), [x * 1.5, 1.1, .48], root);
    const coffee = mesh(new THREE.CircleGeometry(.062, 20), material('#644a3a'), [mug.position.x, 1.167, .48], root); coffee.rotation.x = -Math.PI / 2;
  }
  const centerpiece = mesh(new THREE.CylinderGeometry(.18, .22, .2, 20), material('#f6f1e5'), [0, 1.14, .55], root);
  for (let i = 0; i < 5; i++) {
    const a = i * Math.PI * .4;
    const leaf = sphere(root, material(i % 2 ? '#71a98b' : '#3f806b'), [Math.sin(a)*.1, 1.34, .55+Math.cos(a)*.1], [.06, .2, .045]); leaf.rotation.z = Math.sin(a)*.65;
  }
  centerpiece.castShadow = true;
  return root;
}
