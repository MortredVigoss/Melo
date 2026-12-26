// Host-owned playback facts are reusable by every runtime. A title/Intent, model prose, global audio activity
// and a failed action are never this proof. The Agent says that something was to play (phone_finish with
// playing=true) and names it; the phone compares that name with the player in front of it. What the user's
// words ask for is the Agent's to understand: until 2026-12-26 a pattern read it from them, so "播放量最高的
// 视频是哪个" could not be finished without a video playing, and "放首歌" was never checked.
export function playbackGoalReceipt(goal, observations = []) {
  const row = observations.filter(row => row?.type === 'tool' && ['phone_action', 'phone_workflow', 'run_workflow'].includes(row.name)).at(-1);
  const proof = row?.nativeCompletion;
  if (row?.ok !== true || row.executed !== true || row.nativeAction !== 'finish' || proof?.version !== 1 || proof.predicate !== 'media.playing' || proof.goal !== goal || proof.checked !== true ||
      !['media_session', 'ui_player_control'].includes(proof.source) || !proof.packageName || !proof.screenId || !proof.title || !row.id) return null;
  return { text: goal, kind: 'external_effect', status: 'met', evidenceIds: [row.id] };
}
