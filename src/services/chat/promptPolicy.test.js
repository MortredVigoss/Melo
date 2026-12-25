import test from 'node:test';
import assert from 'node:assert/strict';
import { buildLanguageConstraint, buildOutputHardConstraints } from './systemPrompt.js';
import { classifyIntent, classifyRisk } from '../../retrieval/intentRouter.js';

test('language default yields to explicit translation and persona language requests', () => {
  const prompt = buildLanguageConstraint('请把这段翻译成英文');
  assert.match(prompt, /explicit.*(?:language|translation)/i);
  assert.doesNotMatch(prompt, /NO EXCEPTIONS|ENTIRELY|Do NOT mix languages/);
});

test('desktop output permits requested formatting without weakening safety', () => {
  const prompt = buildOutputHardConstraints();
  assert.match(prompt, /explicit.*format/i);
  assert.match(prompt, /safety|approval/i);
  assert.doesNotMatch(prompt, /no \*\*|highest priority/);
});

test('risk is independent of writing and coding intent', async () => {
  assert.equal(await classifyIntent('帮我写一份药物剂量说明'), 'creative');
  assert.equal(classifyRisk('帮我写一份药物剂量说明'), 'high');
  assert.equal(classifyRisk('帮我写一首关于海的诗'), 'normal');
});
