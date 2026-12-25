import test from 'node:test';
import assert from 'node:assert/strict';
import { BUILTIN_SKILLS } from '../shared/agent/skill/skillService.js';
import { formatRelative } from './format.js';
import { LANGUAGES, setLanguage } from './i18n.js';
import { agentLabel, chatTitle, searchBucketItem, skillDescription } from './serverCopy.js';

test('names and texts the server writes in English show in the interface language; the person\'s own stay as typed', () => {
  setLanguage('zh-CN');
  assert.equal(chatTitle('New chat'), '新对话');
  assert.equal(agentLabel({ name: 'Custom agent 2' }), '自定义 Agent 2');
  assert.equal(agentLabel({ name: 'Melo' }), 'Melo');
  assert.equal(skillDescription({ id: 'mine', source: 'custom', description: 'My own words' }), 'My own words');
  const page = searchBucketItem({ kind: 'feature', id: 'feature-safety', title: 'Safety', subtitle: 'Review rules', meta: 'Feature' });
  assert.deepEqual([page.title, page.meta], ['安全', '页面']);
  assert.equal(searchBucketItem({ kind: 'project', id: 'project:1', title: 'Search', subtitle: 'Model notes' }).title, 'Search');
});

test('every built-in skill has a description in the interface language', () => {
  setLanguage('zh-CN');
  for (const skill of BUILTIN_SKILLS) assert.match(skillDescription({ ...skill, source: 'built-in' }), /[一-鿿]/, skill.id);
});

test('a time reads naturally in every language', () => {
  const now = Date.parse('2026-12-25T10:00:00Z');
  for (const { id } of LANGUAGES) {
    setLanguage(id);
    assert.ok(formatRelative('2026-12-25T09:59:50Z', '', { now }));
    assert.match(formatRelative('2026-12-25T07:00:00Z', '', { now }), /3/);
  }
  setLanguage('zh-CN');
  assert.equal(formatRelative('2026-12-25T07:00:00Z', '', { now }), '3小时前');
  assert.equal(formatRelative('', '还没有'), '还没有');
});
