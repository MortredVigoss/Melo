// Host-owned playback facts are reusable by every runtime. A title/Intent,
// model prose, global audio activity and a failed action are never this proof.
const compact = value => String(value || '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
export function mediaGoal(goal) {
  const raw = String(goal || '').trim();
  const request = raw.match(/^(?:(?:请|帮我|请帮我|麻烦你?|能不能|可以|please|could you|can you)\s*)*(?:播放|播一下|放一下|play|resume)\s*(.+)$/iu);
  const forbidden = /不要播放|别播放|不(?:要|用)播放|do not play|don't play|\bwhy\b|为什么|怎么|如何|[?？]/iu.test(raw);
  const simple = !!request && !forbidden && !/[；;\n]|然后|并且|另外|再帮|导航|天气|评分|推荐|比较|总结|分析|\b(?:then|and|weather|navigate|compare|summarize|recommend|research)\b/iu.test(raw);
  const target = request ? request[1].replace(/^(?:一下|那个|这个|一首|一段|一个|the |some )+/iu, '').replace(/(?:吧|一下|please)[。.!！]*$/iu, '').trim() : '';
  return { requiresPlayback: simple, simple, target };
}
function matchesTarget(target, title, artist) {
  const parts = target.split('的');
  const wanted = compact(parts.at(-1));
  if (wanted.length < 2 || !compact(title).includes(wanted)) return false;
  // An unresolved creator/ASR alias deliberately falls back to semantic review.
  return parts.length < 2 || compact(title + artist).includes(compact(parts.slice(0, -1).join('的')));
}
export function playbackGoalReceipt(goal, observations = []) {
  const intent = mediaGoal(goal);
  if (!intent.simple) return null;
  const row = observations.filter(row => row?.type === 'tool' && ['phone_action', 'phone_workflow', 'run_workflow'].includes(row.name)).at(-1);
  const proof = row?.nativeCompletion;
  if (row?.ok !== true || row.executed !== true || row.nativeAction !== 'finish' || proof?.version !== 1 || proof.predicate !== 'media.playing' || proof.goal !== goal || proof.checked !== true ||
      !['media_session', 'ui_player_control'].includes(proof.source) || !proof.packageName || !proof.screenId || !proof.title || !row.id || !matchesTarget(intent.target, proof.title, proof.artist || '')) return null;
  return { text: goal, kind: 'external_effect', status: 'met', evidenceIds: [row.id] };
}
