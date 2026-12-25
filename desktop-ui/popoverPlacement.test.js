import test from 'node:test';
import assert from 'node:assert/strict';
import { popoverPosition } from './popoverPlacement.js';

const box = (left, top, width, height = 36) => ({ left, top, right: left + width, bottom: top + height });

test('a menu stays inside narrow and short windows at either screen edge', () => {
  for (const viewport of [{ width: 390, height: 844 }, { width: 700, height: 320 }]) {
    const panel = { width: Math.min(320, viewport.width - 32), height: Math.min(460, viewport.height - 40) };
    for (const anchor of [box(10, 10, 100), box(viewport.width - 112, viewport.height - 50, 100)]) {
      for (const area of [null, { left: 200, right: viewport.width }]) {
        const position = popoverPosition(anchor, panel, viewport, area);
        assert.ok(position.left >= 16 && position.left + panel.width <= viewport.width - 16);
        assert.ok(position.top >= 16 && position.top + panel.height <= viewport.height - 16);
      }
    }
  }
});

test('a menu lines up with the outer edge of its control and leaves the space beside its area free', () => {
  const viewport = { width: 1080, height: 700 }, area = { left: 200, right: 1080 }, panel = { width: 300, height: 200 };
  assert.deepEqual(popoverPosition(box(290, 550, 40), panel, viewport, area), { left: 290, top: 338 });
  assert.deepEqual(popoverPosition(box(900, 550, 100), panel, viewport, area), { left: 700, top: 338 });
  assert.equal(popoverPosition(box(202, 550, 20), panel, viewport, area).left, 216);
  // Below the control when there is no room above it.
  assert.equal(popoverPosition(box(290, 60, 40), panel, viewport, area).top, 108);
  // A menu wider than its area may use the whole window.
  assert.equal(popoverPosition(box(290, 550, 40), { width: 860, height: 200 }, viewport, area).left, 204);
});
