import test from 'node:test';
import assert from 'node:assert/strict';
import { deliveryEvidence, effectBinding, executionRecord, fitTexts } from './evidence.js';
import { estimateTextTokens } from './tokenEstimate.js';
import { completionObservation } from './completion.js';

const row = (id, text, extra = {}) => ({ id, type: 'source', name: 'fetch_url', ok: true, executed: true, url: 'https://fixture.invalid/' + id, reading: 'extracted', text, ...extra });

test('texts are shortened only when together they do not fit, longest first, and a cut one says so', () => {
  const rows = [{ id: 'a', text: 'x'.repeat(200) }, { id: 'b', text: 'y'.repeat(60_000) }, { id: 'c', text: 'z'.repeat(300) }];
  assert.equal(fitTexts(rows, 100_000), rows, 'what fits is not touched');
  const cut = fitTexts(rows, 4000);
  assert.deepEqual([cut[0], cut[2]], [rows[0], rows[2]], 'short pages stay whole');
  assert.equal(cut[1].truncated, true);
  assert.ok(cut.reduce((sum, each) => sum + estimateTextTokens(each.text), 0) <= 4400);
  // A Chinese page costs more tokens than an English one of the same length.
  const length = text => fitTexts([{ id: 'p', text }], 3000)[0].text.length;
  assert.ok(length('天气预报'.repeat(10_000)) < length('forecast'.repeat(5000)));
  assert.ok(fitTexts(Array.from({ length: 2000 }, (_, i) => ({ id: i, text: 'x'.repeat(100) })), 0).every(each => each.text === ''));
});

test('what an answer is written from: every page once, windows of one page side by side, failures in short', () => {
  const page = 'P'.repeat(5000);
  const out = Object.fromEntries(deliveryEvidence([
    row('first', page, { url: 'https://a.example/x' }), row('again', page, { url: 'https://a.example/x' }),
    row('window', 'the next part of the page', { url: 'https://a.example/x', reading: 'partial', truncated: true }),
    { id: 'failed', type: 'tool', name: 'web_search', ok: false, executed: true, output: 'F'.repeat(3000) },
  ]).map(each => [each.id, each]));
  assert.deepEqual([out.first.text, out.again.text, out.window.text, out.failed.text.length], [page, '', 'the next part of the page', 160]);
  assert.deepEqual([out.first.truncated, out.window.truncated, out.window.reading, out.failed.ok], [false, true, 'partial', false]);
});

test('the record of a turn comes from its receipts', () => {
  const tool = (name, effect, extra = {}) => ({ id: name, type: 'tool', name, effect, ok: true, executed: true, output: 'x', ...extra });
  const record = executionRecord([row('p', 'text'), row('s', 'text', { reading: 'snippet' }), row('e', ' '), tool('file_read', 'read'), tool('npm test', 'compute'), tool('file_write', 'write'), tool('denied', 'write', { ok: false, executed: false })]);
  assert.deepEqual([record.reads.map(each => each.id), record.changes.map(each => each.id), record.tried], [['p'], ['file_write'], 4]);
  assert.equal(executionRecord([tool('file_delete', 'write', { binding: { operation: 'delete', targets: [] } })]).changes.length, 0, 'a delete that removed nothing');
  const wants = (kinds, rows) => executionRecord(rows, { requested: kinds }).unperformed;
  assert.deepEqual([wants(['write'], []), wants(['write'], [tool('file_read', 'read')]), wants(['write'], [tool('bash', 'unknown')]), wants(['write'], [tool('mail', 'write', { ok: false })]), wants(['navigate'], []), wants([], [])], [true, true, false, false, false, false]);
  assert.equal(executionRecord(undefined).tried, 0);
  assert.ok(!wants(['send'], [row('p', 'text', { historyTruncated: true })]), 'the oldest rows are gone, and the action may be among them');
  const failed = (...rows) => executionRecord(rows).unsuccessful, refused = tool('bash', 'unknown', { ok: false, executed: false });
  assert.ok(!failed({ ...refused, historyTruncated: true }));
  assert.deepEqual([failed(refused), failed(tool('mail', 'write', { ok: false })), failed(refused, tool('file_write', 'write'))], [true, true, false]);
  assert.deepEqual([failed(), failed(tool('file_read', 'read', { ok: false })), failed(tool('bash', 'unknown', { ok: false }))], [false, false, false], 'nothing was to be changed, or the command ran and its error is the result');
});

test('looking something up is no operation, running a command always is', () => {
  const seen = (name, effect, extra = {}) => executionRecord(completionObservation({ id: 'c', name, ok: false, executed: false, declaration: { effect }, ...extra }), null, 'done');
  assert.deepEqual([seen('device_location', 'read').unsuccessful, seen('reminder', 'unknown').unsuccessful], [false, true]);
  // The user can ask for exactly this command (`ls`): it was carried out.
  assert.equal(seen('bash', 'read', { ok: true, executed: true }).unperformed, false);
  assert.equal(seen('file_read', 'read', { ok: true, executed: true }).unperformed, true);
});

test('a file receipt names the files a call really changed', () => {
  assert.deepEqual(effectBinding('file_write', { path: './a.txt' }), { operation: 'write', target: 'a.txt' });
  assert.deepEqual(effectBinding('file_move', { src: 'a', dst: 'b' }), { operation: 'move', source: 'a', target: 'b' });
  assert.deepEqual(effectBinding('file_delete', {}, { removed: ['a', 'b'], failed: [{ path: 'b' }] }), { operation: 'delete', targets: ['a'] });
  assert.equal(effectBinding('bash', { command: 'rm a' }), undefined);
});
