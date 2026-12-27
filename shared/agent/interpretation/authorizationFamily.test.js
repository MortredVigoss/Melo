import test from 'node:test';
import assert from 'node:assert/strict';
import { parseInterpretation, mayRequestEffect, requestsEffect, imageBatchChange } from './parse.js';
import { hostedToolAllowed, producesMedia } from '../retrieval/requestPolicy.js';
import { initialTurnPolicy } from '../turnAccess.js';

const text = 'mach das bitte für mich in der Karten App';
const reading = (effects, { message = text, modes = { authorization: 'model' }, ...fields } = {}) => ({ modes, text: message, ...parseInterpretation(JSON.stringify({ taskType: 'factual', risk: 'normal', restrictions: [],
  requestedEffects: effects.map(([kind, confidence = 0.95, medium = 'none', target = message]) => ({ kind, confidence, medium, target })), needsCurrentData: false, continuesPrevious: false, replyLanguage: 'de', refersToPreviousAttachment: false, linksToRead: [], ...fields }), { text: message }) });
const failed = { modes: { authorization: 'model' }, ok: false, reason: 'TIMEOUT' };

test('a continuation confirms only the same active image batch with complete current evidence',()=>{
  const message='keep the original plan, process each separately';
  const effect={kind:'generate_media',medium:'image',revises:true,imageGrouping:'each',
    target:message,confidence:0.98,imagePlanUpdate:'confirm'};
  const decision=(changes={},extra={})=>reading([],{message,continuesPrevious:true,
    requestedEffects:[{...effect,...changes}],...extra}).value;
  const confirmed=decision();
  assert.equal(imageBatchChange(confirmed,'each'),null);
  assert.equal(imageBatchChange(confirmed,'together'),'changed');
  assert.equal(imageBatchChange(decision({imagePlanUpdate:'revise'}),'each'),'changed');
  for (const change of [{revises:false},{imagePlanUpdate:'unknown'},{imageGrouping:'unspecified'}])
    assert.equal(imageBatchChange(decision(change),'each'),'unconfirmed');
  assert.equal(imageBatchChange(decision({}, {continuesPrevious:false}),'each'),'unconfirmed');
  for (const extra of [{truncated:true},{clipped:true},{effectsComplete:false},{urlsToRead:['https://example.invalid/']}])
    assert.equal(imageBatchChange({...confirmed,...extra},'each'),'unconfirmed');
});

test('media needs a proven request; everything else stays as it is', () => {
  const policy = effects => initialTurnPolicy(reading(effects));
  assert.equal(policy([]).mediaUnconfirmed, true); assert.equal(policy([['generate_media', 0.5, 'image']]).mediaUnconfirmed, true); assert.equal(policy([['generate_media', 0.95, 'image']]).mediaUnconfirmed, undefined);
  assert.equal(initialTurnPolicy(failed).mediaUnconfirmed, true); assert.equal(initialTurnPolicy().mediaUnconfirmed, undefined);
  assert.equal(hostedToolAllowed('image_generation', policy([])), false); assert.equal(hostedToolAllowed('native_web_search', policy([])), true);
  for (const [tool, args, expected] of [[{ id: 'image' }, { action: 'generate' }, true], [{ id: 'image' }, { action: 'process' }, false], [{ id: 'x', capability: 'generateMedia' }, {}, true], [{ id: 'x', capability: () => { throw new Error('x'); } }, {}, true], [{ id: 'web_search', capability: 'network' }, {}, false]]) assert.equal(producesMedia(tool, args), expected);
});

test('an effect is either asked for, possibly asked for, or neither', () => {
  const read = reading([['write', 0.9], ['delete', 0.2], ['edit', 0.95, 'none', 'words nobody wrote']]).value;
  assert.deepEqual(['write', 'delete', 'edit'].map(kind => [requestsEffect(read, kind), mayRequestEffect(read, kind)]), [[true, false], [false, true], [false, false]]);
  assert.deepEqual(reading([['generate_media', 0.9, 'image'], ['generate_media', 0.9, 'hologram']]).value.effects.map(row => row.medium), ['image', null]);
});
