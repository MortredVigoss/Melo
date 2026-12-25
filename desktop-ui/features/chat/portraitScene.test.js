import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { portraitLoader, portraitPlacement, portraitSelection } from './portraitScene.js';
import { createPortraitRenderer, fits } from './portraitRenderer.js';
import { connectionAppearance } from './conversationPortrait.js';

const image = (path) => sharp(fileURLToPath(new URL('../..' + path, import.meta.url)));

test('four model effort levels use twelve distinct local HD poses, with the original layered baseline', async () => {
  const groups = new Set();
  for (const [effort, tier] of [
    ['minimal', 'low'],
    ['medium', 'medium'],
    ['high', 'high'],
    ['xhigh', 'max'],
  ]) {
    const config = {
      llmConnections: {
        activeId: 'local',
        profiles: [
          { id: 'local', model: 'opaque', modelMetadata: { opaque: { defaultReasoningEffort: effort } } },
        ],
      },
    };
    assert.equal(connectionAppearance(config).tier, tier);
    for (const pose of ['idle', 'think', 'work']) {
      const selection = portraitSelection({ tier, pose });
      groups.add(selection.files.join(','));
      for (const file of selection.files) {
        const m = await image(file).metadata();
        assert.equal(m.pages ?? 1, 1);
        assert.equal(m.hasAlpha, true, file);
        assert.ok(m.width >= 1024 && m.height >= 1024, file);
      }
    }
  }
  assert.equal(groups.size, 12);
  assert.deepEqual(portraitSelection({ tier: 'auto', pose: undefined }).files, [
    '/opening/hair-left.webp',
    '/opening/hair-right.webp',
    '/opening/portrait.webp',
  ]);
  assert.equal(portraitSelection({ tier: '../foo', pose: 'unknown' }).tier, 'medium');
});

test('portrait decode cannot override a newer pose or repaint a discarded conversation', async () => {
  const loaded = [],
    pending = [],
    errors = [];
  const loader = portraitLoader(
    (path) => new Promise((resolve, reject) => pending.push({ resolve, reject, path })),
    (images, { pose }) => loaded.push([pose, images]),
    (e) => errors.push(e),
  );
  const think = loader.load({ tier: 'high', pose: 'think' });
  const work = loader.load({ tier: 'max', pose: 'work' });
  loader.load({ tier: 'max', pose: 'work' });
  assert.equal(pending.length, 2);
  pending[1].resolve('new');
  await work;
  pending[0].resolve('old');
  await think;
  assert.deepEqual(loaded, [['work', ['new']]]);
  const idle = loader.load({ tier: 'low', pose: '' });
  loader.invalidate();
  pending[2].reject(new Error('previous scene'));
  await idle;
  assert.deepEqual(errors, []);
  assert.equal(loaded.length, 1);
  const next = loader.load({ tier: 'low', pose: '' });
  pending[3].reject(new Error('decode failed'));
  await next;
  assert.equal(errors[0].message, 'decode failed');
});

test('a canvas that rises above the figure keeps the artwork at the same size and height above the lower edge', () => {
  const level = portraitPlacement(900, 500, 500);
  const raised = portraitPlacement(900, 600, 500);
  assert.equal(raised.unit, level.unit);
  assert.equal(raised.x, level.x);
  assert.equal(600 - raised.y, 500 - level.y);
  assert.deepEqual(portraitPlacement(900, 500, 0), level);
});

test('the still image of the largest tier has the same place and size as on the canvas, and fills the frame down to its lower edge', async () => {
  const css = await readFile(new URL('./chat.css', import.meta.url), 'utf8');
  const frame = 204 / 129;
  const { y, unit } = portraitPlacement(frame, 1, 1);
  for (const [i, pose] of ['idle', 'think', 'work'].entries()) {
    const [scale, , shift, drop] = fits.standing[i];
    const { width, height } = await image('/opening/pose-max-' + pose + '.webp').metadata();
    const scope = i ? `[data-tier="max"][data-pose="${pose}"] > .conversation-tier-still {` : '[data-tier="max"] > .conversation-tier-still {';
    const rule = css.slice(css.indexOf(scope) + scope.length).split('}')[0];
    const shown = ['top', 'width', 'shift'].map((name) => parseFloat(rule.match(new RegExp(`--still-${name}:(-?[\\d.]+)%`))[1]));
    const drawn = [y + (drop - scale / 2) * unit, (scale * (width / height) * unit) / frame, (shift * unit) / frame].map((n) => n * 100);
    assert.ok(shown.every((n, k) => Math.abs(n - drawn[k]) < 0.15), `${pose}: ${shown} instead of ${drawn}`);
    assert.ok(y + (drop + scale / 2) * unit > 1, `${pose} reaches the lower edge`);
  }
});

test('baseline swaps its three layers together', async () => {
  const ready = [],
    frames = [];
  const loader = portraitLoader(
    (file) => new Promise((resolve) => ready.push(() => resolve(file))),
    (layers) => frames.push(layers),
    assert.fail,
  );
  const paint = loader.load({});
  ready[0]();
  ready[2]();
  await Promise.resolve();
  assert.equal(frames.length, 0);
  ready[1]();
  await paint;
  assert.deepEqual(frames, [portraitSelection({ tier: 'medium' }).files]);
});

test('Ultra idle and reading retain the full vertical and diagonal silhouettes, jointly inside the frame', async () => {
  for (const pose of ['idle', 'work']) {
    const {
      data,
      info: { width, height },
    } = await image('/opening/pose-max-' + pose + '.webp')
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const samples = [];
    for (let y = 0; y < height; y++) {
      let left = width,
        right = -1;
      for (let x = 0; x < width; x++)
        if (data[(y * width + x) * 4 + 3] > 127) {
          left = Math.min(left, x);
          right = x;
        }
      if (right < 0) continue;
      assert.ok(left > 0 && right < width - 1 && y > 0 && y < height - 1, 'uncropped ' + pose);
      const h = y / height;
      if (pose === 'idle' ? h > 0.65 && h < 0.93 : h > 0.09 && h < 0.17)
        samples.push((right + left) / 2 / width);
    }
    assert.ok(samples.length >= 90);
    if (pose === 'idle') {
      assert.ok(samples.every((v) => Math.abs(v - 0.52) < 0.006));
    } else {
      assert.ok(samples[0] < 0.05 && samples.at(-1) > 0.108);
      const slope = (samples.at(-1) - samples[0]) / (samples.length - 1);
      assert.ok(samples.every((v, i) => Math.abs(v - samples[0] - i * slope) < 0.006));
    }
  }
});

test('the CPU fallback never compiles shaders, even when Chromium hands out a software context', () => {
  for (const renderer of ['Google SwiftShader', 'Mesa llvmpipe (LLVM)', 'softpipe', 'Software Rasterizer', null]) {
    const canvas = {
      getContext(kind, options) {
        assert.equal(kind, 'webgl2');
        assert.equal(options.failIfMajorPerformanceCaveat, true);
        if (!renderer) return null;
        return {
          getExtension: () => ({ UNMASKED_RENDERER_WEBGL: 1 }),
          getParameter: () => renderer,
          createShader: () => assert.fail('software fallback must not compile shaders'),
        };
      },
    };
    assert.equal(createPortraitRenderer(canvas), null);
  }
});
