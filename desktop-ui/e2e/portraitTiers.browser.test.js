import test from 'node:test';
import assert from 'node:assert/strict';
import { journey } from '../../src/testSupport/e2e/journey.js';

const options = { entry: 'src/server.js', locale: 'zh-CN', model: { reply: () => '好的。' } };
const FIGURE = '.neural-chat-home .conversation-figure';

test('without motion each thinking level shows its own number of stars, none of them on the face', { timeout: 60_000 }, journey(options, async ({ openPage }) => {
  const page = await openPage({ viewport: { width: 1280, height: 800 } });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.locator(FIGURE).waitFor();
  for (const [tier, count] of [['medium', 1], ['high', 2], ['max', 3]]) {
    const shown = await page.locator(FIGURE).evaluate((figure, level) => {
      figure.dataset.tier = level;
      const frame = figure.getBoundingClientRect(), centre = frame.left + frame.width / 2;
      const still = figure.querySelector('.conversation-tier-still').getBoundingClientRect();
      const stars = [...figure.querySelectorAll('.star-orbit:not(.behind) > i')].map(star => star.getBoundingClientRect()).filter(box => box.width);
      return {
        stars: stars.length, clear: stars.every(box => Math.abs(box.left + box.width / 2 - centre) > frame.width * .2),
        apart: stars.every((box, i) => stars.every((other, k) => i === k || Math.hypot(box.left - other.left, box.top - other.top) > box.width)),
        // The largest tier is cut off at the lower edge and has the head where the other tiers have it.
        settled: !still.height || (Math.abs(still.bottom - frame.bottom) < 2 && Math.abs(still.top - frame.top) < frame.height * .05),
      };
    }, tier);
    assert.deepEqual(shown, { stars: count, clear: true, apart: true, settled: true }, tier);
  }
}));

test('a change of pose keeps the previous picture until the next one is ready, then fades it out', { timeout: 90_000 }, journey(options, async ({ openPage }) => {
  const page = await openPage({ viewport: { width: 760, height: 620 } });
  // The renderer refuses software WebGL, which is all a test machine has. Let it draw here.
  await page.addInitScript(() => {
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (kind, wanted) {
      if (kind !== 'webgl2') return original.call(this, kind, wanted);
      const gl = original.call(this, kind, { ...wanted, failIfMajorPerformanceCaveat: false });
      if (gl) gl.getExtension = () => null;
      return gl;
    };
  });
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route('**/opening/pose-medium-think.webp', async route => { await held; await route.continue(); });
  await page.reload();
  const figure = page.locator(FIGURE);
  await page.locator(`${FIGURE}[data-portrait-ready=true] > canvas[data-pose=idle]`).waitFor({ state: 'attached', timeout: 30_000 });
  await figure.evaluate(async node => {
    globalThis.seen = { hidden: 0, leaving: 0 };
    new MutationObserver(records => {
      for (const record of records) {
        if (record.type === 'attributes' && !node.dataset.portraitReady) seen.hidden++;
        for (const added of record.addedNodes) if (added.dataset?.portraitStage === 'leaving') seen.leaving++;
      }
    }).observe(node, { attributes: true, attributeFilter: ['data-portrait-ready'], childList: true });
    (await import('/features/chat/conversationPortrait.js')).syncConversationPortrait('think');
  });
  assert.deepEqual(await figure.evaluate(node => [node.dataset.pose, node.dataset.portraitReady, node.querySelector('canvas').dataset.pose]), ['think', 'true', 'idle'], 'the previous picture is still on screen');
  release();
  await page.locator(`${FIGURE} > canvas[data-pose=think]`).waitFor({ state: 'attached', timeout: 30_000 });
  await page.locator(`${FIGURE} > canvas[data-portrait-stage=leaving]`).waitFor({ state: 'detached', timeout: 30_000 });
  assert.deepEqual(await page.evaluate(() => seen), { hidden: 0, leaving: 1 }, 'the figure never disappeared');
  assert.equal(await figure.locator('canvas').count(), 1);
}));
