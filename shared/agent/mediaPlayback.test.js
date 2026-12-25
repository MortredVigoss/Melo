import test from 'node:test';
import assert from 'node:assert/strict';
import { mediaGoal, playbackGoalReceipt } from './media/playback.js';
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
test('another title, creator, goal, missing native fields or later device mutation leave the result unproven', () => {
  for (const change of [{title: 'Episode 3'}, {goal: 'Play Episode 3'}, {checked: false}, {screenId: ''}, {packageName: ''}]) unproven(goal, receipt(change));
  unproven('播放周杰伦的晴天', receipt({goal: '播放周杰伦的晴天', title: '晴天', artist: 'Other artist'}));
  const changed = [...receipt(), ...completionObservation({id: 'pause', name: 'phone_action', arguments:{action: 'tap'}, ok: true, executed: true, data:{ok:true}})];
  unproven(goal, changed);
});
test('compound goals and amendments cannot lose remaining deliverables', () => {
  for (const g of ['Play Episode 2 and check the weather', '播放品金庸然后导航回家', '播放品金庸并且告诉我评分', 'Play Episode 2; send a message']) {
    assert.equal(playbackGoalReceipt(g, receipt({goal:g})), null); unproven(g, receipt({goal:g}));
  }
});
test('questions and prohibitions are not playback commands; unresolved ASR names stay on semantic review', () => {
  for (const g of ['不要播放品金庸', '为什么播放不了', 'How do I play Episode 2?', '解释“播放品金庸”']) assert.equal(mediaGoal(g).requiresPlayback, false);
  unproven('播放那个玫瑰树的品金庸', receipt({goal:'播放那个玫瑰树的品金庸', title:'玫瑰叔品金庸', artist:'玫瑰叔'}));
});
test('native playback evidence is preserved before long UI output for fallback review', () => {
  const rows = completionObservation({id:'proof',name:'phone_action',arguments:{action:'finish'},ok:true,executed:true,data:{native_completion:proof,media_playback:{state:'playing',title:'Episode 2'}},output:'x'.repeat(9000)});
  assert.match(rows[0].output.slice(0,1500), /media.playing/);
  assert.deepEqual(rows[0].nativeCompletion, proof);
});

test('a subject in a media title is not a second instruction', () => {
  for (const title of ['天气之子', 'Weather Report', '分析之美']) {
    const g = '播放' + title;
    assert.equal(playbackGoalReceipt(g, receipt({goal:g, title}))?.status, 'met', title);
    assert.equal(playbackGoalReceipt(g, receipt({goal:g, title:'Another'})), null);
    const mixed = g + '，顺便把灯关掉';
    assert.equal(playbackGoalReceipt(mixed, receipt({goal:mixed,title})), null);
    assert.equal(mediaGoal(mixed).simple, false);
  }
  assert.equal(mediaGoal('playlist').simple, false);
});
