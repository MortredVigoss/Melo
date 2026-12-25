import test from 'node:test';
import assert from 'node:assert/strict';
import { inferImageTask } from '../imageTask.js';
import { parseInterpretation } from '../../../../shared/agent/interpretation/parse.js';
import { initialTurnPolicy } from '../../../../shared/agent/turnAccess.js';

const text = 'mach daraus bitte ein Plakat';
const picture = { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } };
const message = (count, content = text) => ({ role: 'user', content: count ? [{ type: 'text', text: content }, ...Array(count).fill(picture)] : content });
const effect = (fields = {}) => ({ kind: 'generate_media', medium: 'image', revises: false, target: text, confidence: 0.95, ...fields });
function reading(effects, fields = {}, previous = []) {
  const raw = { taskType: 'creative', risk: 'normal', restrictions: [], requestedEffects: effects, needsCurrentData: false, continuesPrevious: false, replyLanguage: 'de', refersToPreviousAttachment: false, linksToRead: [], ...fields };
  return { modes: { authorization: 'model' }, text: fields.text || text, ...parseInterpretation(JSON.stringify(raw), { text: fields.text || text, messages: previous }) };
}
const infer = (count, effects, fields, explicit = null) => inferImageTask(text, [message(count)], explicit, reading(effects, fields));
const short = task => task && [task.action, task.separately === true];

test('supplied pictures are changed or used as the request says', () => {
  assert.deepEqual(short(infer(0, [effect()])), ['generate', false]);
  assert.deepEqual(short(infer(2, [effect()])), ['generate', false], 'one picture from two references');
  assert.deepEqual(short(infer(1, [effect({ revises: true })])), ['edit', false]);
  assert.deepEqual(short(infer(2, [effect({ revises: true })])), ['edit', true]);
  assert.equal(infer(2, [effect({ revises: undefined })]), null);
});

test('anything that would pay for something else is left to the loop', () => {
  assert.equal(infer(0, [effect({ revises: true })]), null, 'the picture to change is not at hand');
  assert.equal(infer(0, [effect()], { refersToPreviousAttachment: true }), null);
  assert.equal(infer(0, [effect()], { needsCurrentData: true }), null);
  assert.equal(infer(0, [effect(), { ...effect(), kind: 'send', medium: 'none', confidence: 0.5 }]), null, 'the message asks for more');
  assert.equal(infer(0, [effect({ medium: 'audio' })]), null);
  // The words of an earlier message authorize it, but they would not be in the prompt.
  const yes = 'ja', earlier = [{ role: 'user', content: text }];
  const resumed = reading([effect()], { text: yes, continuesPrevious: true }, earlier);
  assert.equal(resumed.value.effects[0].verified, true);
  assert.equal(inferImageTask(yes, [...earlier, message(0, yes)], null, resumed), null);
  const linked = text + ' https://example.com/a', withLink = reading([effect()], { text: linked, linksToRead: [1] });
  assert.equal(inferImageTask(linked, [message(0, linked)], null, withLink), null);
});

test('choices on screen keep their options', () => {
  const options = { action: 'auto', ocr: true, detail: 'high', references: [{ attachmentId: 'a', role: 'style' }] };
  const kept = task => [task.action, task.ocr, task.detail, task.references.length, task.undecided === true];
  assert.deepEqual(kept(infer(1, [], {}, options)), ['analyze', true, 'high', 1, false]);
  assert.deepEqual(kept(infer(1, [effect({ confidence: 0.3 })], {}, options)), ['analyze', true, 'high', 1, true]);
  assert.deepEqual(kept(inferImageTask(text, [message(1)], options, { modes: { authorization: 'model' }, ok: false })), ['analyze', true, 'high', 1, true]);
  assert.equal(infer(0, [], {}, { action: 'generate', count: 3 }).count, 3);
});

test('without a reading the rules name the picture task; the turn still asks before it runs', () => {
  const missing = { modes: { authorization: 'model' }, ok: false, reason: 'TIMEOUT' };
  for (const words of ['生成一张海报', 'draw a picture of a lighthouse', '不要生成图片，解释一下就好', '你好']) assert.deepEqual(inferImageTask(words, [message(0, words)], null, missing), inferImageTask(words, [message(0, words)], null), words);
  assert.equal(inferImageTask('生成一张海报', [message(0, '生成一张海报')], null, missing).action, 'generate');
  assert.equal(initialTurnPolicy('生成一张海报', [], missing).mediaUnconfirmed, true);
});
