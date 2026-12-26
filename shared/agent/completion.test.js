import test from 'node:test';
import assert from 'node:assert/strict';
import { completionReceipt as receipt, completionSummary, completionResult, completionObservation, SOURCE_TEXT_CHARS } from './completion.js';
const goal = 'Research Sydney brunch';
const source = { id: 'read-1', type: 'source', executed: true, ok: true, url: 'https://fixture.invalid/menu', reading: 'extracted', text: 'Sydney brunch menu with breakfast dishes and observed opening hours for this fixture.' };
const input = { goal, kind: 'research', reply: 'Sydney brunch: https://fixture.invalid/menu', observations: [source] };
test('ordinary answers complete without tools; a missing answer never does', () => {
  assert.equal(receipt({ reply: 'Hello' }).outcome, 'completed');
  assert.equal(receipt({ reply: 'Hello' }).goalState, 'not_applicable');
  assert.equal(receipt({ reply: '' }).outcome, 'blocked');
});

test('what stands behind an answer is told from the receipts: a read page supports it, a snippet or nothing does not', () => {
  const state = observations => { const row = receipt({ ...input, observations }); return [row.outcome, row.reason, row.goalState]; };
  assert.deepEqual(state([source]), ['completed', 'SOURCES_READ', 'supported']);
  for (const changed of [{ type: 'effect' }, { reading: 'snippet' }, { reading: 'unknown' }, { text: '' }])
    assert.deepEqual(state([{ ...source, ...changed }]).slice(0, 2), ['completed', 'ANSWER_DELIVERED'], JSON.stringify(changed));
  assert.equal(state([{ ...source, reading: 'snippet' }])[2], 'unverified', 'something was looked up and no page was read');
  assert.equal(state([])[2], 'not_applicable');
  // Neither the words of the answer nor those of the request are matched against the page.
  assert.deepEqual(state([{ ...source, text: 'Ein Café serviert morgens Eier.' }]), state([source]));
});

test('the receipt names the pages, never their text', () => {
  const result = receipt(input);
  assert.deepEqual(result.evidenceIds, ['read-1']);
  assert.equal(JSON.stringify(result).includes(source.text), false);
  assert.equal(completionSummary(result), completionSummary({ outcome: 'completed', reason: 'SOURCES_READ' }));
});

test('an action counts as done because a tool reported it, not because the answer says so', () => {
  const write = { id: 'w', name: 'file_write', type: 'tool', effect: 'write', ok: true, executed: true, output: 'saved' };
  const state = (observations, task) => { const row = completionResult({ goal: 'Create the file', reply: 'Done, achieved.', observations, task }); return [row.kind, row.outcome, row.reason]; };
  assert.deepEqual(state([write]), ['action', 'completed', 'ACTIONS_RECORDED']);
  assert.deepEqual(state([{ ...write, ok: false, executed: false, output: 'denied' }]), ['answer', 'partial', 'NO_TOOL_SUCCEEDED']);
  const wanted = { version: 1, original: 'Create the file', amendments: [], revision: 1, delivery: { requested: ['write'] } };
  assert.deepEqual(state([], wanted), ['action', 'partial', 'REQUESTED_ACTION_NOT_PERFORMED']);
  assert.deepEqual(state([write], wanted), ['action', 'completed', 'ACTIONS_RECORDED']);
  assert.deepEqual(state([source, write]), ['research-action', 'completed', 'ACTIONS_RECORDED']);
});

test('only a matching goal that the host checked on the device is called verified', () => {
  const action = { type: 'device-visible-facts', checked: true, goal: 'Open Settings', evidenceId: 'screen-check-1' };
  const params = { kind: 'action', goal: action.goal, reply: 'Settings visible', verifiedActions: [action] };
  assert.equal(receipt(params).goalState, 'verified');
  assert.equal(receipt({ ...params, goal: 'Open Calendar' }).goalState, 'not_applicable');
  assert.equal(receipt({ ...params, verifiedActions: [{ ...action, checked: false }] }).goalState, 'not_applicable');
});
test('cancellation and budget exhaustion are distinct from successful delivery', () => {
  assert.equal(receipt({ ...input, terminalReason: 'CANCELLED' }).outcome, 'cancelled');
  for (const terminalReason of ['BUDGET_EXHAUSTED', 'DEADLINE_EXCEEDED', 'ROUND_LIMIT']) assert.equal(receipt({ ...input, terminalReason }).outcome, 'budget_exhausted');
  assert.equal(receipt({ ...input, terminalReason: 'NO_PROGRESS' }).outcome, 'partial');
  assert.equal(receipt({ ...input, observations: [], terminalReason: 'NO_PROGRESS' }).outcome, 'blocked');
});

test('a connectivity reply is delivered without inventing a research requirement', () => {
  for (const goal of [
    '这是更新后的连通性检查。请只回复：更新验证通过。不要调用工具。',
    '连通性检查，请回复 OK',
    '请检查这句话的语法：“I is ready.”',
    '请核查这个计算：2 + 2 = 4',
    'Do not use tools. Only reply: current weather.',
    '不用任何工具，只根据已有知识回答：为什么会下雨？',
  ]) {
    const result = completionResult({ goal, reply: '已回答。' });
    assert.equal(result.kind, 'answer', goal);
    assert.equal(result.outcome, 'completed', goal);
    assert.equal(result.goalState, 'not_applicable', goal);
    assert.equal(result.reason, 'ANSWER_DELIVERED', goal);
  }
});

test('the words of a request never decide how its answer is recorded', () => {
  for (const goal of ['操作系统是什么？', 'How do I open a file in Python?', '写个脚本删除目录下的临时文件', '请搜索今天的新闻，只回复一句。', '读取 https://other.invalid/page，总结发布日期', 'Explain how a tree grows.']) {
    const result = completionResult({ goal, reply: 'Here it is.', locale: 'zh' });
    assert.deepEqual([result.kind, result.outcome, result.reason], ['answer', 'completed', 'ANSWER_DELIVERED'], goal);
  }
  for (const terminalReason of ['CANCELLED', 'DEADLINE_EXCEEDED', 'REQUEST_FAILED']) assert.notEqual(completionResult({ goal, reply: 'OK', terminalReason }).outcome, 'completed');
  assert.equal(completionResult({ goal, reply: '' }).reason, 'NO_FINAL_ANSWER');
});

// 2026-11-07 review: the kind of source and how much of its text was kept are separate facts.
test('a long provider answer stays provider-reported; only a read page becomes a partial read', () => {
  // A source row keeps one whole page window (SOURCE_TEXT_CHARS; 16 000 before 2026-11-10).
  const long = 'Opening hours are 8am to 4pm. ' + 'x'.repeat(SOURCE_TEXT_CHARS), exact = 'y'.repeat(SOURCE_TEXT_CHARS);
  const rows = completionObservation({ id: 'hosted:0', name: 'web_search', ok: true, executed: true, output: 'Provider-reported completed Search', sources: [
    { url: 'https://cafe.example/hours', reading: 'provider', text: long },
    { url: 'https://cafe.example/menu', reading: 'snippet', text: long },
    { url: 'https://cafe.example/page', text: long },
    { url: 'https://cafe.example/exact', reading: 'provider', text: exact },
    { url: 'https://cafe.example/whole', text: exact }] });
  const by = Object.fromEntries(rows.filter(row => row.type === 'source').map(row => [row.url.split('/').pop(), row]));
  assert.deepEqual([by.hours.reading, by.hours.truncated, by.hours.text.length], ['provider', true, SOURCE_TEXT_CHARS]);
  assert.deepEqual([by.menu.reading, by.menu.truncated], ['snippet', true]);
  assert.deepEqual([by.page.reading, by.page.truncated], ['partial', true], 'a cut page is a partial read');
  assert.deepEqual([by.exact.reading, 'truncated' in by.exact], ['provider', false], 'text of exactly the limit is kept whole');
  assert.deepEqual([by.whole.reading, 'truncated' in by.whole], ['extracted', false]);
});

test('an open point, a doubt or a missing review is said beside a delivered answer and never makes it undelivered', () => {
  const state = task => { const row = completionResult({ ...input, task: { version: 1, original: goal, amendments: [], revision: 1, ...task }, locale: 'zh' }); return [row.outcome, row.reason, row.summary]; };
  assert.deepEqual(state({ openClaim: '降雨概率' }), ['completed', 'OPEN_CLAIM', '已完成 · 有一处没能查实，已在回答里注明']);
  assert.deepEqual(state({ independentReview: { status: 'done', doubts: [{ problem: 'x' }] } }).slice(0, 2), ['completed', 'INDEPENDENT_REVIEW_DOUBTS']);
  assert.deepEqual(state({ independentReview: { status: 'unavailable' } }).slice(0, 2), ['completed', 'INDEPENDENT_REVIEW_UNAVAILABLE']);
  assert.deepEqual(state({ independentReview: { status: 'done' } }).slice(0, 2), ['completed', 'INDEPENDENT_REVIEW_PASSED']);
});

test('an answer written before a limit is complete; one written at the limit is partial; without one the limit is the result', () => {
  const at = (task, reply = 'Answer') => { const row = receipt({ ...input, reply, task, terminalReason: 'LIMIT_DELIVERED' }); return [row.outcome, row.reason, row.limitReason]; };
  assert.deepEqual(at({ answerWritten: true, limitReason: 'DEADLINE_EXCEEDED' }), ['completed', 'LIMIT_DELIVERED', 'DEADLINE_EXCEEDED']);
  assert.deepEqual(at({ answerWritten: false }), ['partial', 'LIMIT_DELIVERED', 'ROUND_LIMIT']);
  assert.equal(receipt({ ...input, reply: '', terminalReason: 'ROUND_LIMIT' }).outcome, 'budget_exhausted');
});

test('a page is recorded once: the row of the tool that read it names its source', () => {
  const rows = completionObservation({ id: 'p', name: 'fetch_url', ok: true, executed: true, output: 'Page text', data: { url: 'https://fixture.invalid/p', text: 'Page text' } });
  assert.deepEqual(rows.map(row => [row.id, row.type, row.output ?? row.text]), [['p', 'tool', ''], ['p:source:0', 'source', 'Page text']]);
  assert.deepEqual([rows[0].source, rows[0].reading], ['p:source:0', 'extracted']);
});
