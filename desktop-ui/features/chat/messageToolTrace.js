// Bug audit 2026-10-18 U12: a `[工具轨迹]` message (persisted when a run is
// stopped after tools already ran — src/services/chat/toolTraceReplay.js) is a
// record for the next turn, not a reply. It renders compactly: no avatar, no
// model receipt, no read-aloud button; TTS never streams it either. Pure
// renderer so it can be tested without a DOM.
import { t, ui } from '../../i18n.js';
import { toolName } from '../../executionText.js';

//
// 2026-10-19: the iPhone writes the same trace text (shared/protocol/
// agent-loop.json `toolTrace`), but the v1 sync message carries only
// id/role/content/createdAt, so a synced phone trace has no `kind`: it is
// recognised by the shared prefix and its status by the header label.
export const TOOL_TRACE_PREFIX = '[工具轨迹]';
const FAILED_LABEL = '本轮失败';

export const isToolTraceMessage = message => message?.role === 'assistant'
  && (message?.kind === 'tool-trace' || (typeof message?.content === 'string' && message.content.startsWith(TOOL_TRACE_PREFIX)));

export function renderToolTraceMessage(message, escape) {
  if (!isToolTraceMessage(message)) return '';
  const header = String(message?.content || '').split('\n', 1)[0];
  const status = String(message?.metadata?.toolTrace?.status || (message?.kind !== 'tool-trace' && header.includes(FAILED_LABEL) ? 'failed' : 'cancelled'));
  // `completed` is written for a successful turn when successful tool records are shown (MELO_TOOL_TRACE_ALWAYS).
  const label = status === 'failed' ? t('失败') : status === 'interrupted' ? t('已中断') : status === 'completed' ? t('已完成') : t('已取消');
  const chip = `<span class="chip is-muted tool-trace-status">${escape(label)}</span>`;
  return renderCalls(message?.metadata?.toolTrace?.calls, chip, escape)
    || ui`<div class="tool-trace-body">${chip}<p class="tool-trace-text">${escape(message.content || '')}</p></div>`;
}

// The text above is written for the model (tool ids, arguments, "✓"). A trace that also holds its calls is shown in
// words: what had been carried out when the turn broke off, and what has to be looked at before it is done again.
const CALL_STATES = { done: ['✓', '已完成'], failed: ['✕', '没有成功'], unknown: ['?', '结果不明，请先核实'] };
function renderCalls(calls, chip, escape) {
  if (!calls || !Array.isArray(calls.actions)) return '';
  const rows = calls.actions.map(call => {
    const [mark, words] = CALL_STATES[call.state] || CALL_STATES.unknown;
    return `<li class="run-step is-${call.state === 'done' ? 'done' : 'failed'}"><span class="run-step-icon" aria-hidden="true">${mark}</span><span class="run-step-title">${escape(toolName(call.tool))}</span><span class="run-step-detail">${escape([call.subject, t(words)].filter(Boolean).join(' · '))}</span></li>`;
  });
  const lines = [calls.more > 0 && t('还有 {count} 项操作', { count: calls.more }), calls.lookups > 0 && t('另外查阅了 {count} 次资料', { count: calls.lookups })].filter(Boolean);
  if (!rows.length && !lines.length) return '';
  return ui`<div class="tool-trace-body">${chip}<div class="tool-trace-calls"><p>${rows.length ? t('这一轮已经执行的操作：') : t('这一轮没有改动任何内容。')}</p>
    ${rows.length ? `<ol>${rows.join('')}</ol>` : ''}${lines.length ? `<p>${escape(lines.join(' · '))}</p>` : ''}</div></div>`;
}
