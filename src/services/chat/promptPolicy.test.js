import test from 'node:test';
import assert from 'node:assert/strict';
import { buildLanguageConstraint, buildOutputHardConstraints } from './systemPrompt.js';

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
