// What the running reply is doing right now, shown inside the chat (the side
// panel keeps the full record). Same rules as RunProgress.steps on the phone:
// only real scene steps, latest three roll through the chat.
// Tool labels live in ../../executionText.js (one table for the steps, the
// pills, the task space and the execution detail). Add a label there when
// registering a tool the user sees.
import { appliedEdits, renderFileRecord } from '../../executionDetails.js';
import { TOOL_NAMES } from '../../executionText.js';
const oneLine = value => String(value || '').replace(/\s+/g, ' ').trim().slice(0, 90);

export function stepState(status) {
  if (['completed', 'done', 'succeeded'].includes(status)) return 'done';
  if (['failed', 'cancelled', 'error', 'interrupted'].includes(status)) return 'failed';
  return 'running';
}

// `text` is how the caller names things in the interface language
// (executionText.js: stageName, stageOutput, toolName, callOutcome). The scene
// keeps an English fallback of a stage's name and output next to its message
// id, and a stop stage's output is a reason code: printed as recorded, a
// Chinese interface showed "Checking task delivery" and "REPEATED_TOOL_FAILURE"
// (agent audit 2026-11-10). Without `text` the recorded values are used.
export const CHAT_STEP_LIMIT = 3;

export function sceneSteps(scene, limit = CHAT_STEP_LIMIT, text = {}) {
  if (!scene) return [];
  const steps = [];
  const stageTitle = stage => text.stageName?.(stage) || stage.name || stage.id;
  const stageDetail = stage => (text.stageOutput ? text.stageOutput(stage) : stage.output) || stage.input;
  const toolTitle = op => text.toolName ? text.toolName(op.name) : TOOL_NAMES[op.name] || op.name || '工具';
  for (const stage of scene.pipeline || []) {
    const detail = stage.channel === 'reasoning-summary' ? oneLine(String(stage.output || '').split('\n').filter(Boolean).at(-1)) : oneLine(stageDetail(stage));
    // Bug audit U5: a stage that only ever reported `completed` has no
    // startedAt; fall back to its finish time so the list keeps its order.
    steps.push({ id: `stage:${stage.id}`, title: stageTitle(stage), detail, state: stepState(stage.status), at: stage.startedAt || stage.finishedAt || stage.at || '' });
  }
  for (const op of scene.operations || []) {
    // A call that was refused or never ran says so before what it was asked to do.
    const detail = oneLine([text.callOutcome?.(op), op.change?.path || op.command || op.query || op.input || op.resultSummary].filter(Boolean).join(' · '));
    steps.push({ id: `op:${op.id}`, title: toolTitle(op), detail, state: stepState(op.status), at: op.startedAt || op.finishedAt || op.at || '' });
  }
  const ordered = steps.every(step => step.at) ? [...steps].sort((a, b) => a.at.localeCompare(b.at)) : steps;
  return ordered.slice(Math.max(0, ordered.length - limit));
}

export function renderRunSteps(steps, escapeHtml, translate = text => text, expanded = false, files = null) {
  if (!steps.length) return '';
  const icon = { running: '<span class="run-step-spinner" aria-hidden="true"></span>', done: '✓', failed: '✕' };
  const rows = steps.map(step => {
    const key = escapeHtml(step.id);
    const file = files?.get(step.id);
    if (file) return `<li class="edit-step" data-neural-key="${key}">${file}</li>`;
    const detail = step.detail ? `<span class="run-step-detail">${escapeHtml(step.detail)}</span>` : '';
    return `<li class="run-step is-${step.state}" data-neural-key="${key}"><span class="run-step-icon">${icon[step.state]}</span><span class="run-step-title">${escapeHtml(translate(step.title))}</span>${detail}</li>`;
  });
  return `<ol class="${expanded ? 'activity-steps' : 'run-steps'}" aria-label="${escapeHtml(translate('正在进行的步骤'))}">${rows.join('')}</ol>`;
}

// One visible step, with a disclosure for this run's public stage and tool
// history. Never infer a successful edit from a command or a planned action.
export function renderActivity(scene, escape, translate, text, fallback = '') {
  const steps = sceneSteps(scene, Infinity, text);
  const recent = steps.findLast(step => step.state === 'running') || steps.at(-1);
  // The existing turn banner owns submission/waiting. Do not invent
  // execution or thinking before the first public record has arrived.
  if (!recent) return fallback;
  const heading = recent;
  const run = escape(scene?.runId || '');
  // The modification itself is the disclosure. Listing it again above the
  // timeline would create a second, non-interactive copy of the same action.
  const files = new Map(appliedEdits(scene).map(op => ['op:' + op.id, renderFileRecord(scene.runId, op)]));
  const rows = renderRunSteps(steps, escape, translate, true, files);
  const commandNote = scene?.operations?.some(op => op.name === 'bash' && !op.change)
    ? '<p class="list-row-meta">' + escape(translate('命令记录不包含逐行文件差异。')) + '</p>' : '';
  return '<details class="live-record" data-neural-key="progress-' + run + '" data-progress-run="' + run + '">' +
    '<summary><span class="live-label">' + escape(translate('执行中')) + '</span>' +
    renderRunSteps([heading], escape, translate) + '<span class="live-count">' + escape(translate('执行详情')) +
    '</span></summary><div class="activity-body">' + rows + commandNote + '</div></details>';
}
