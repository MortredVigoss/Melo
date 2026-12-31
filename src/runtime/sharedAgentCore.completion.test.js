import test from 'node:test';
import assert from 'node:assert/strict';
import { createCoreTurn } from './sharedAgentCore.js';

test('the receipt names the pages the host saw read, and no page a reply merely mentions', () => {
  const turn = createCoreTurn({ goal: 'Research Sydney brunch', allowedTools: ['web_search'], clock: () => 0 });
  const reply = 'A cafe serves breakfast. https://invented.invalid/menu';
  const before = turn.receipt('', reply, '');
  assert.deepEqual([before.outcome, before.reason, before.evidenceIds], ['completed', 'ANSWER_DELIVERED', []]);
  turn.observeNative({id: 'search', name: 'native_web_search', status: 'completed', sources: [
    {url: 'https://fixture.invalid/menu', reading: 'extracted', text: 'A local cafe serves a morning meal including eggs and pancakes every day.'},
  ]});
  const after = turn.receipt('', reply, '');
  assert.deepEqual([after.outcome, after.goalState, after.reason, after.evidenceIds], ['completed', 'supported', 'SOURCES_READ', ['search:source:0']]);
});

const root = '/workspace';
function carriedOut(name, args, result) {
  const turn = createCoreTurn({ goal: '整理文件', workspacePath: root, allowedTools: [name] }), call = { id: 'c', name, arguments: args };
  turn.update('request'); turn.update('calls', { calls: [call] });
  assert(turn.permits(call.id));
  turn.results([{ call, result: { output: 'ok', ...result } }]);
  turn.candidate('整理好了。');
  return { receipt: turn.receipt('', '整理好了。', ''), row: turn.observations.find(row => row.id === 'c'), reply: turn.goalReply('整理好了。', 'zh') };
}

test('only files that really went to the trash or came back count as a change, also in a batch that failed in part', () => {
  const args = { paths: ['b.txt', 'dir/c.txt'] };
  const all = carriedOut('file_delete', args, { ok: true, meta: { removed: ['/workspace/b.txt', '/workspace/dir/c.txt'], failed: [] } });
  assert.deepEqual([all.receipt.outcome, all.receipt.reason], ['completed', 'ACTIONS_RECORDED']);
  assert.deepEqual(all.row.binding, { operation: 'delete', targets: ['/workspace/b.txt', 'b.txt', '/workspace/dir/c.txt', 'dir/c.txt'] });
  // One of two went. The record says which one, and the batch is still a failed one.
  const part = carriedOut('file_delete', args, { ok: false, meta: { removed: ['/workspace/b.txt'], failed: [{ path: '/workspace/dir/c.txt', reason: 'busy' }] } });
  assert.deepEqual(part.row.binding, { operation: 'delete', targets: ['/workspace/b.txt', 'b.txt'] });
  assert.deepEqual([part.row.ok, part.row.executed], [false, true]);
  assert.deepEqual([part.receipt.outcome, part.receipt.reason], ['partial', 'ACTIONS_PARTLY_RECORDED']);
  assert.equal(part.reply, '整理好了。', 'one file is gone: the answer does not say that nothing was carried out');
  // The tool reports success although nothing was there to remove or restore.
  const none = carriedOut('file_delete', { paths: ['b.txt'] }, { ok: true, meta: {} });
  assert.deepEqual([none.receipt.outcome, none.receipt.reason], ['partial', 'NO_TOOL_SUCCEEDED']);
  assert.equal(none.reply, '整理好了。\n\n执行记录：这次试过的改动或操作都没有执行成功。');
  const restored = carriedOut('file_restore', { action: 'restore', operationId: 'operation' }, { ok: true, meta: { restored: ['/workspace/b.txt'], skipped: [{ path: '/workspace/c.txt', reason: 'exists' }] } });
  assert.deepEqual([restored.receipt.reason, restored.row.binding.targets], ['ACTIONS_RECORDED', ['/workspace/b.txt', 'b.txt']]);
  assert.equal(carriedOut('file_restore', { action: 'restore', operationId: 'operation' }, { ok: true, meta: { restored: [], skipped: [{ path: '/workspace/c.txt', reason: 'exists' }] } }).receipt.outcome, 'partial');
});

test('the record holds the path a write or a move really used, not the one it was asked for', () => {
  const write = carriedOut('file_write', { path: 'a.txt', content: 'text' }, { ok: true, meta: { path: '/elsewhere/a.txt' } });
  assert.deepEqual(write.row.binding, { operation: 'write', targets: ['/elsewhere/a.txt'] });
  const move = carriedOut('file_move', { src: 'a.txt', dst: 'b.txt' }, { ok: true, meta: { src: '/workspace/dir/a.txt', dst: '/workspace/b.txt' } });
  assert.deepEqual(move.row.binding, { operation: 'move', targets: ['/workspace/b.txt', 'b.txt'], sources: ['/workspace/dir/a.txt', 'dir/a.txt'] });
});

test('a host cannot issue another model request while waiting or retain settled permits',()=>{
  const turn=createCoreTurn({goal:'check',allowedTools:['file_read'],clock:()=>1});
  assert.equal(turn.next('round').action,'request');
  turn.update('request');
  assert.throws(()=>turn.update('request'),{code:'PENDING_MODEL'});
  const call={id:'read',name:'file_read',arguments:{path:'record'}};
  turn.update('calls',{calls:[call]});
  assert.equal(turn.permits(call.id),true);
  assert.throws(()=>turn.update('request'),{code:'PENDING_EFFECT'});
  turn.results([{call,result:{ok:true,output:'record'}}]);
  assert.equal(turn.permits(call.id),false);
  assert.equal(turn.next('round').action,'request');
});
