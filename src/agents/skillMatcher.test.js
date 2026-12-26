import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectTurnSkills } from './skillMatcher.js';
import { buildSkillTool } from './skillExecutor.js';

const skill = (id, extra = {}) => ({ id, name: id, description: `about ${id}`, systemPrompt: `How to ${id}.`, triggers: [], tags: [], enabled: true, type: 'prompt', ...extra });
const chosen = (skills, text, options) => { const { inPrompt, asTools } = selectTurnSkills(skills, text, options); return [inPrompt.map(row => row.id), asTools.map(row => row.id)]; };

test('every enabled skill reaches the model: in the prompt when it is always on, named or triggered, else as a tool', () => {
  const all = [skill('notes'), skill('house-style', { tags: ['always-on'], triggers: ['x-ray'] }), skill('publisher', { triggers: ['deploy'], tags: ['python'] }),
    skill('runner', { type: 'executable', triggers: ['run'] }), skill('off', { enabled: false, triggers: ['deploy'] })];
  assert.deepEqual(chosen(all, 'Explain a python cloud project.'), [['notes', 'house-style'], ['publisher', 'runner']], 'a shared tag puts nothing into the prompt and hides nothing');
  assert.deepEqual(chosen(all, 'please deploy'), [['publisher', 'notes', 'house-style'], ['runner']]);
  for (const text of ['Use Publisher without logging in', 'Can I use Publisher without risk?']) assert.ok(chosen(all, text)[0].includes('publisher'), text);
  assert.deepEqual(chosen(all, 'publishers deployed'), [['notes', 'house-style'], ['publisher', 'runner']], 'whole words only');
  assert.deepEqual(chosen([skill('zh', { triggers: ['周报'] })], '帮我写这周的周报'), [['zh'], []]);
  assert.deepEqual([chosen([], 'x'), chosen(null, 'x'), chosen(all, undefined)[0]], [[[], []], [[], []], ['notes', 'house-style']]);
});

test('a long list hides nobody: the first sixteen in full, the others on demand, the ones that are asked for in front', () => {
  const many = Array.from({ length: 20 }, (_, index) => skill(`tool${index}`, { type: 'executable' }));
  const { asTools } = selectTurnSkills(many, 'use tool18 now');
  assert.deepEqual([asTools.length, asTools[0].id, asTools.filter(row => row.deferrable).length], [20, 'tool18', 4]);
  const always = Array.from({ length: 18 }, (_, index) => skill(`style${index}`));
  assert.deepEqual(chosen(always, 'style17').map(list => list.length), [16, 2]);
  assert.equal(chosen(always, 'style17')[0][0], 'style17');
});

test('a prompt skill as a tool gives its instructions, which are neither evidence nor work', async () => {
  const tool = buildSkillTool(skill('publisher', { triggers: ['deploy', 'ship it'], deferrable: true }));
  assert.deepEqual([tool.id, tool.effect, tool.requiresPermission, tool.deferrable], ['skill:publisher', 'read', false, true]);
  assert.match(tool.description, /about publisher For: deploy, ship it\./);
  assert.deepEqual(await tool.run(), { ok: true, output: 'Skill: publisher\nHow to publisher.', meta: { bookkeeping: true } });
  assert.equal(buildSkillTool(skill('empty', { systemPrompt: '  ' })), null);
});
