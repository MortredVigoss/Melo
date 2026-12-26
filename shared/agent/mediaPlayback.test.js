import test from 'node:test';
import assert from 'node:assert/strict';
import { goalCandidate, startGoal } from './goal.js';
import { completionObservation, completionResult } from './completion.js';
import { evaluate } from './index.js';
const goal = 'Play Episode 2';
const proof = { version: 1, checked: true, predicate: 'media.playing', goal, title: 'Episode 2', artist: 'Creator', packageName: 'media.app', screenId: 'fresh', source: 'media_session' };
const receipt = (changes = {}, options = {}) => completionObservation({ id: 'played', name: 'phone_action', arguments: { action: 'finish' }, ok: true, executed: true, data: { ok: true, native_completion: { ...proof, ...changes } }, ...options });
// Without the proof the answer is delivered like any other, and nothing calls it proven.
const unproven = (g, rows) => { const state = candidate(g, rows); assert.deepEqual([state.phase, state.decision, state.nativeProof, state.requirements], ['finished', 'deliver', undefined, []], g); };
const candidate = (g = goal, rows = receipt()) => goalCandidate(startGoal(g), { reply: 'Episode 2 is playing.', roundsLeft: 10, tools: ['phone_action'], observations: rows });
test('verified native playback closes a simple whole goal with the proof of the device on every host', () => {
  const state = candidate();
  assert.equal(state.phase, 'finished'); assert.equal(state.decision, 'complete');
  assert.equal(completionResult({ goal, reply: state.candidate, task: state, observations: receipt() }).outcome, 'completed');
  assert.equal(evaluate({version: 1, op: 'goal', action: 'candidate', state: startGoal(goal), observations: receipt(), candidate: {reply: 'Playing.', tools: ['phone_action'], roundsLeft: 5}}).value.decision, 'complete');
});
test('title only, Intent dispatch, global audio and failed or unexecuted results never count as that proof', () => {
  for (const rows of [receipt({ predicate: 'media.opened' }), receipt({source: 'audio_active'}), receipt({}, {ok: false}), receipt({}, {executed: false}), completionObservation({id: 'open', name: 'phone_action', arguments: {action: 'open_link'}, ok: true, executed: true, data: {title: 'Episode 2', audio_active: true, native_completion: proof}})]) {
    unproven(goal, rows);
  }
});
test('another goal, missing native fields or later device mutation leave the result unproven', () => {
  for (const change of [{title: ''}, {goal: 'Play Episode 3'}, {checked: false}, {screenId: ''}, {packageName: ''}]) unproven(goal, receipt(change));
  const changed = [...receipt(), ...completionObservation({id: 'pause', name: 'phone_action', arguments:{action: 'tap'}, ok: true, executed: true, data:{ok:true}})];
  unproven(goal, changed);
});
test('the wording of the goal decides nothing: what the phone checked counts', () => {
  for (const g of ['放首歌', '来点轻音乐', '播放那个玫瑰树的品金庸', 'something to listen to, please', '¿Me pones música?']) {
    const rows = receipt({ goal: g, title: '玫瑰叔品金庸' }), state = candidate(g, rows);
    assert.deepEqual([state.phase, state.decision, state.nativeProof], ['finished', 'complete', 'media.playing'], g);
  }
});
test('native playback evidence is preserved before long UI output for fallback review', () => {
  const rows = completionObservation({id:'proof',name:'phone_action',arguments:{action:'finish'},ok:true,executed:true,data:{native_completion:proof,media_playback:{state:'playing',title:'Episode 2'}},output:'x'.repeat(9000)});
  assert.match(rows[0].output.slice(0,1500), /media.playing/);
  assert.deepEqual(rows[0].nativeCompletion, proof);
});
