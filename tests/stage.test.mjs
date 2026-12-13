import test from 'node:test';
import assert from 'node:assert/strict';
import { Box3, Mesh, Vector3 } from 'three';
import { CAST, createAgent, createRoom } from '../stage/agentAssets.ts';

function dispose(root) {
  root.traverse(object => {
    if (object instanceof Mesh) { object.geometry.dispose(); object.material.dispose(); }
  });
}

test('four original characters have distinct identities and animated speech parts', () => {
  assert.equal(new Set(CAST.map(agent => agent.id)).size, 4);
  assert.equal(new Set(CAST.map(agent => agent.color)).size, 4);
  for (const spec of CAST) {
    const agent = createAgent(spec);
    assert.equal(agent.id, spec.id);
    assert.equal(agent.arms.length, 2);
    assert.equal(agent.mouth.parent, agent.head);
    assert.equal(agent.eyes.length, 2);
    assert.equal(agent.pupils.length, 2);
    assert.equal(agent.brows.length, 2);
    assert.equal(agent.teeth.parent, agent.head);
    assert.equal(agent.teeth.visible, false);
    assert.equal(agent.torso.parent, agent.root);
    let count = 0;
    agent.root.traverse(object => { if (object instanceof Mesh) { count++; assert.ok(object.geometry.attributes.position.count > 0); } });
    assert.ok(count >= 30, 'character has sculpted geometry, not a placeholder');
    const bounds = new Box3().setFromObject(agent.root).getSize(new Vector3());
    assert.ok(bounds.y > 2 && bounds.y < 3);
    assert.ok(Number.isFinite(bounds.x));
    dispose(agent.root);
  }
});

test('roundtable contains bespoke furniture and props inside bounded scene', () => {
  const room = createRoom();
  const size = new Box3().setFromObject(room).getSize(new Vector3());
  assert.ok(size.x > 7 && size.x < 8);
  assert.ok(size.y < 2);
  assert.ok(room.children.length >= 20);
  dispose(room);
});
