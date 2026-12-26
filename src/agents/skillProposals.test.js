/**
 * Tests for Phase 3D — background skill-proposal clustering.
 *
 * Covers:
 *   - extractToolCallsFromMessages pulls both `role:'tool'` shapes AND
 *     inline <tool_call>…</tool_call> blocks in assistant content
 *   - the tool record of a real reply is read
 *   - proposeSkillsFromActivity needs enough calls, an effect outside the chat and a repetition
 *   - a workflow keeps its name from scan to scan
 *   - store dedupes by seedId
 *   - store.dismiss prevents resuggestion
 *   - store.prune caps maxEntries
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  extractToolCallsFromMessages,
  proposeSkillsFromActivity,
  createSkillProposalStore,
  __internals__,
} from './skillProposals.js';

const { toolCallSimilarity } = __internals__;

// ─── extractToolCallsFromMessages ────────────────────────────────────────────

test('extractToolCallsFromMessages: picks up role:"tool" shape', () => {
  const out = extractToolCallsFromMessages([
    { role: 'user', content: 'hi' },
    { role: 'tool', toolName: 'web_search', args: { query: 'x' } },
    { role: 'tool', toolName: 'save_file', args: { path: '/tmp/x.txt' } },
  ]);
  assert.equal(out.length, 2);
  assert.equal(out[0].toolId, 'web_search');
  assert.equal(out[1].toolId, 'save_file');
});

test('extractToolCallsFromMessages: picks up <tool_call> in assistant content', () => {
  const out = extractToolCallsFromMessages([
    {
      role: 'assistant',
      content: [
        '<tool_call>{"id":"1","name":"telegram_send","arguments":{"to":"chat"}}</tool_call>',
        '<tool_call>{"id":"2","name":"web_search","arguments":{"query":"z"}}</tool_call>',
      ].join('\n'),
    },
  ]);
  assert.deepEqual(
    out.map(t => t.toolId),
    ['telegram_send', 'web_search'],
  );
});

test('extractToolCallsFromMessages: tolerates malformed <tool_call> JSON', () => {
  const out = extractToolCallsFromMessages([
    { role: 'assistant', content: '<tool_call>{bad json}</tool_call>' },
  ]);
  assert.equal(out.length, 0);
});

// ─── similarity  ──────────────────────────────────────────────

test('toolCallSimilarity: identical sets → 1, disjoint → 0', () => {
  const a = [{ toolId: 'x' }, { toolId: 'y' }];
  const b = [{ toolId: 'x' }, { toolId: 'y' }];
  assert.equal(toolCallSimilarity(a, b), 1);

  const c = [{ toolId: 'p' }];
  assert.equal(toolCallSimilarity(a, c), 0);
});

test('toolCallSimilarity: partial overlap → Jaccard', () => {
  const a = [{ toolId: 'x' }, { toolId: 'y' }, { toolId: 'z' }];
  const b = [{ toolId: 'x' }, { toolId: 'w' }];
  // A ∩ B = {x}; A ∪ B = {x,y,z,w} → 1/4 = 0.25
  assert.equal(toolCallSimilarity(a, b), 0.25);
});

// ─── proposeSkillsFromActivity ───────────────────────────────────────────────

// How a conversation keeps the calls of a reply (toolProtocol.js buildToolChainRecord).
const reply = (...calls) => ({ role: 'assistant', content: 'Done.', metadata: { toolChain: { version: 1, protocol: 'responses',
  turns: calls.map(([name, args = {}], index) => ({ text: '', toolCalls: [{ id: `call_${index}`, name, arguments: JSON.stringify(args) }], toolResults: [] })) } } });
const chat = (chatId, ...calls) => ({ chatId, messages: [{ role: 'user', content: 'the weekly report again' }, reply(...calls)] });
const REPORT = [['web_search'], ['file_read'], ['file_write', { path: 'report.md' }]];

test('the tool calls of a reply are read from its record', () => {
  assert.deepEqual(extractToolCallsFromMessages(chat('c', ...REPORT).messages).map(row => [row.toolId, row.args]), [['web_search', {}], ['file_read', {}], ['file_write', { path: 'report.md' }]]);
});

test('a workflow is proposed when it came back and changed something', () => {
  const proposals = (...activities) => proposeSkillsFromActivity(activities).map(row => [row.occurrences, row.involvesConnectors, row.involvesWrites]);
  assert.deepEqual(proposals(chat('c2', ...REPORT), chat('c1', ...REPORT)), [[2, false, true]]);
  assert.deepEqual(proposals(chat('c2', ['web_search'], ['file_read'], ['mcp__notion__create_page']), chat('c1', ['web_search'], ['file_read'], ['mcp__notion__create_page'])), [[2, true, false]]);
  assert.deepEqual(proposals(chat('c1', ...REPORT)), [], 'once is no repetition');
  assert.deepEqual(proposals(chat('c2', ...REPORT.slice(1)), chat('c1', ...REPORT.slice(1))), [], 'too little to save');
  const reading = [['web_search'], ['fetch_url'], ['pdf', { action: 'read' }]];
  assert.deepEqual(proposals(chat('c2', ...reading), chat('c1', ...reading)), [], 'reading changes nothing, also when the tool can write');
  const other = [['mcp__mail__send'], ['mcp__mail__send'], ['mcp__mail__send']];
  assert.equal(proposals(chat('d', ...REPORT), chat('c', ...other), chat('b', ...REPORT), chat('a', ...other)).length, 2, 'two workflows stay apart');
});

test('the next scan finds the same proposal again, and a dismissed one does not come back', () => {
  const store = createSkillProposalStore();
  let now = 1;
  const scan = (...activities) => store.addMany(proposeSkillsFromActivity(activities, { nowFn: () => now++ }));
  assert.equal(scan(chat('c2', ...REPORT), chat('c1', ...REPORT)), 1);
  assert.equal(scan(chat('c3', ...REPORT), chat('c2', ...REPORT), chat('c1', ...REPORT)), 0);
  store.dismiss(store.list()[0].seedId);
  assert.equal(scan(chat('c3', ...REPORT), chat('c1', ...REPORT)), 0);
});

// ─── store ───────────────────────────────────────────────────────────────────

test('store: addMany dedupes by seedId and respects dismissed set', () => {
  const store = createSkillProposalStore();
  const added1 = store.addMany([
    { seedId: 's1', chatId: 'c1', createdAt: 1 },
    { seedId: 's2', chatId: 'c2', createdAt: 2 },
  ]);
  assert.equal(added1, 2);

  // Duplicate seedId → 0 new.
  const added2 = store.addMany([{ seedId: 's1', createdAt: 3 }]);
  assert.equal(added2, 0);

  // Dismiss then re-add → still 0.
  store.dismiss('s2');
  assert.equal(store.isDismissed('s2'), true);
  const added3 = store.addMany([{ seedId: 's2', createdAt: 4 }]);
  assert.equal(added3, 0);
});

test('store: list returns newest first', () => {
  const store = createSkillProposalStore();
  store.addMany([
    { seedId: 'a', createdAt: 100 },
    { seedId: 'b', createdAt: 500 },
    { seedId: 'c', createdAt: 300 },
  ]);
  const list = store.list();
  assert.deepEqual(list.map(p => p.seedId), ['b', 'c', 'a']);
});

test('store: prunes to maxEntries, dropping oldest', () => {
  const store = createSkillProposalStore({ maxEntries: 2 });
  store.addMany([
    { seedId: 'old', createdAt: 100 },
    { seedId: 'mid', createdAt: 200 },
  ]);
  store.addMany([{ seedId: 'new', createdAt: 300 }]);
  assert.equal(store.size(), 2);
  assert.equal(store.get('old'), null);
  assert.ok(store.get('mid'));
  assert.ok(store.get('new'));
});

test('store: dismiss removes + remembers to block future re-adds', () => {
  const store = createSkillProposalStore();
  store.addMany([{ seedId: 'x', createdAt: 1 }]);
  assert.equal(store.dismiss('x'), true);
  assert.equal(store.get('x'), null);
  // Future add of same seedId is blocked.
  assert.equal(store.addMany([{ seedId: 'x', createdAt: 2 }]), 0);
});
