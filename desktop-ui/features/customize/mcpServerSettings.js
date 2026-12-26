import { escapeHtml, t, ui } from '../../i18n.js';
import { agentLabel } from '../../serverCopy.js';

// What went wrong with a connection, in words (kinds: src/mcp/connectionProblem.js).
const PROBLEMS = {
  refused: '服务拒绝了连接，通常是 token 不对、过期或没有权限。',
  'no-service': '这个地址有回应，但不是 MCP 服务。请核对 URL。',
  http: '服务自己出错了，请稍后再试。',
  silent: '服务一直没有回应。',
  'no-address': '找不到这个网址。请核对 URL，或检查网络。',
  'not-running': '那个地址上没有程序在运行。',
  certificate: '服务的安全证书有问题，没有连接。',
  unreachable: '连不上这个地址，请检查网络后再试。',
  'no-program': '找不到启动这个服务的程序，或没有权限运行它。',
  stopped: '这个服务的程序启动后就退出了。',
  lost: '连接断开了。',
};
const problemText = problem => t(PROBLEMS[problem.kind] || PROBLEMS.unreachable);

/** One line for the notice after adding a service. */
export const mcpProblemNotice = problem => problem ? problemText(problem) : t('未连接');

export function renderMcpProblem(problem) {
  if (!problem) return '';
  const said = [problem.status ? `HTTP ${problem.status}` : '', problem.detail || ''].filter(Boolean).join(' · ');
  return `<div data-mcp-problem="${escapeHtml(problem.kind)}"><div class="list-row-meta">${escapeHtml(problemText(problem))}</div>${said
    ? ui`<details><summary>原始信息</summary><pre class="mcp-problem-detail">${escapeHtml(said)}</pre></details>` : ''}</div>`;
}

// Keyed by Agent: a tick that is not saved yet stays with its Agent when the list around it changes (neuralDom.js).
const agentBoxes = (agents, checked, needsNetwork) => agents.map(agent => `<label class="mcp-agent" data-neural-key="agent-${escapeHtml(agent.id)}"><input type="checkbox" name="agentIds" value="${escapeHtml(agent.id)}" ${checked(agent) ? 'checked' : ''}><span>${escapeHtml(agentLabel(agent))}${
  needsNetwork && agent.offline ? ` <small>${t('没有开联网，开了才能用')}</small>` : ''}</span></label>`).join('');

/** In the form for a new service. New Agents get every service, so the ones there are start out ticked too. */
export const renderNewMcpAgents = (agents = []) => agents.length ? ui`<fieldset class="mcp-agents"><legend>哪些 Agent 可以用它</legend>${agentBoxes(agents, () => true, true)}</fieldset>` : '';

const TIMES = [[60, '1 分钟'], [300, '5 分钟'], [900, '15 分钟'], [1800, '30 分钟']];

/** Who may use a service and how long one call may take. */
export function renderMcpServerSettings(server, agents = []) {
  if (!server || !agents.length) return '';
  const allowed = agents.filter(agent => server.agentIds?.includes(agent.id));
  const usable = allowed.filter(agent => !(server.needsNetwork && agent.offline));
  const seconds = server.timeoutSeconds;
  const times = !seconds || TIMES.some(([value]) => value === seconds) ? TIMES : [...TIMES, [seconds, null]];
  // Keyed, as what stands above it in the row comes and goes with the connection. Without it a dropped connection
  // closed these settings and lost what was not saved.
  return ui`<div data-mcp-agents="${usable.length}" data-neural-key="mcp-agents"><div class="list-row-meta">${usable.length
    ? t('可以用它的 Agent：{names}', { names: escapeHtml(usable.map(agentLabel).join('、')) })
    : t('还没有 Agent 可以用它，所以对话里用不了。')}</div>
    <details data-mcp-settings><summary>${usable.length ? t('更改设置') : t('选择可以用它的 Agent')}</summary>
      <fieldset class="mcp-agents"><legend>哪些 Agent 可以用它</legend>${agentBoxes(agents, agent => allowed.includes(agent), server.needsNetwork)}</fieldset>
      ${server.narrowedProjects?.length ? ui`<div class="list-row-meta">这些项目单独设过权限，在那里还要另外打开：${escapeHtml(server.narrowedProjects.join('、'))}</div>` : ''}
      ${seconds ? ui`<label class="label"><span>一次调用多久没有动静就停止等待</span><select name="timeoutSeconds" class="input">${times.map(([value, label]) =>
        `<option value="${value}" ${value === seconds ? 'selected' : ''}>${label ? t(label) : t('{count} 秒', { count: value })}</option>`).join('')}</select></label>` : ''}
      <div class="inline-actions"><button type="button" class="small-button" data-action="manage-save-mcp-settings" data-server-name="${escapeHtml(server.id)}">保存</button></div>
    </details></div>`;
}

/** What the user ticked in one of the two forms above. */
export const chosenAgents = panel => [...panel.querySelectorAll('[name=agentIds]')].filter(box => box.checked).map(box => box.value);
