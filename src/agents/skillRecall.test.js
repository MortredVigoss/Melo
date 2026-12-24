import test from 'node:test';
import assert from 'node:assert/strict';
import { recallSkills } from './skillRecall.js';
import { selectTurnSkills } from './skillMatcher.js';

const skill = (id, extra = {}) => ({ id, name: id, description: 'about ' + id, triggers: ['use ' + id], enabled: true, type: 'prompt', ...extra });
// Vectors by the angle a text is given; the similarity of two texts is the cosine between them.
const provider = (angles, seen = []) => ({ modelId: 'fixture-' + Math.random(), async embed(text) { seen.push(text); const angle = Object.entries(angles).find(([part]) => text.includes(part))?.[1]; return angle === undefined ? null : Float32Array.from([Math.cos(angle), Math.sin(angle)]); } });

test('skills close in meaning are found in any words, a few at most', async () => {
  const skills = ['alpha', 'beta', 'gamma', 'delta'].map(id => skill(id));
  const angles = { anfrage: 0, alpha: 0.05, beta: 0.2, gamma: 1.4, delta: 0.55 };
  assert.deepEqual(await recallSkills(skills, 'eine anfrage', { provider: provider(angles) }), ['alpha', 'beta'], 'delta clears the floor but not the distance to the best');
  assert.deepEqual(await recallSkills([skill('gamma')], 'eine anfrage', { provider: provider(angles) }), []);
  const many = Array.from({ length: 9 }, (_, index) => skill('same' + index));
  assert.equal((await recallSkills(many, 'eine anfrage', { provider: provider({ anfrage: 0, same: 0 }) })).length, 4);
  assert.deepEqual(await recallSkills([skill('alpha', { enabled: false }), skill('beta', { type: 'executable' })], 'eine anfrage', { provider: provider(angles) }), []);
});

test('a missing, failing or slow model finds nothing and holds nothing up', async () => {
  const skills = [skill('alpha')];
  assert.deepEqual(await recallSkills(skills, 'x', { provider: { modelId: 'none', embed: async () => null } }), []);
  assert.deepEqual(await recallSkills(skills, 'x', { provider: { modelId: 'broken', embed: async () => { throw new Error('x'); } } }), []);
  assert.deepEqual(await recallSkills(skills, 'x', { provider: { modelId: 'slow', embed: () => new Promise(() => {}) }, waitMs: 5 }), []);
  assert.deepEqual(await recallSkills(skills, '  ', { provider: { modelId: 'x', embed: async () => assert.fail('nothing to read') } }), []);
});

test('texts are read once', async () => {
  const seen = [], model = provider({ anfrage: 0, alpha: 0 }, seen);
  for (let i = 0; i < 3; i++) await recallSkills([skill('alpha')], 'eine anfrage', { provider: model });
  assert.equal(seen.length, 2);
});

test('a related skill joins the ones the words name and never overrules an opt-out', () => {
  const skills = [skill('alpha'), skill('beta'), skill('off', { enabled: false })];
  const ids = (text, options) => selectTurnSkills(skills, text, [], options).map(row => row.id);
  assert.deepEqual(ids('use alpha now'), ['alpha']);
  assert.deepEqual(ids('use alpha now', { recalled: ['beta', 'off'] }), ['alpha', 'beta']);
  assert.deepEqual(ids('without beta please', { recalled: ['beta'] }), []); assert.deepEqual(ids('不要任何技能', { recalled: ['beta'] }), []);
  const meant = { byMeaning: true, recalled: ['beta'] };
  assert.deepEqual(ids('use alpha now', { ...meant, recalled: [] }), ['alpha'], 'a skill that is named is asked for');
  const quiet = [skill('alpha', { name: 'Alpha skill', id: 'id-1', triggers: ['weekly'] }), skill('beta')];
  assert.deepEqual([undefined, { byMeaning: true }, meant].map(options => selectTurnSkills(quiet, 'my weekly thing', [], options).map(row => row.name)), [['Alpha skill'], [], ['beta']], 'by meaning, trigger words load nothing');
  const crowd = Array.from({ length: 20 }, (_, index) => skill('s' + index, { tags: ['always-on'], triggers: [] }));
  assert.equal(selectTurnSkills(crowd, 'something', [], { recalled: ['s19'] })[0].id, 's19', 'a long list of defaults does not displace it');
});
