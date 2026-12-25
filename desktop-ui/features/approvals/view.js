import { formatTime } from '../../format.js';
// Capability elevation surfaces (2026-10-20): the prompt card a reply stream
// raises (same look as the tool permission dialog) and the «临时授权» list
// shown in Agent settings and Customize → Safety. The Chinese strings are the
// shared contract's source texts (shared/protocol/agent-loop.json
// capabilityElevation); the catalog translates them.
import { t, ui } from '../../i18n.js';
import { agentLabel } from '../../serverCopy.js';
import { approvalsState } from './state.js';
import { getBootstrap, escapeHtml, icon } from './context.js';
import { ensureGrants } from './controller.js';
import { momentText, whenText } from '../schedules/text.js';

const BOOLEAN_LABELS = {
  readFiles: () => t('读取文件'), writeFiles: () => t('修改文件'), runCommands: () => t('运行命令'), network: () => t('联网'),
  knowledgeMemory: () => t('知识与记忆'), generateMedia: () => t('生成媒体'), delegate: () => t('委派'),
};
const LIST_LABELS = {
  mcpServers: id => t('MCP 服务「{id}」', { id }),
  skills: id => t('技能「{id}」', { id }),
  connectors: id => t('连接器「{id}」', { id }),
};

function atomLabel(atom) {
  const text = String(atom || '');
  if (BOOLEAN_LABELS[text]) return BOOLEAN_LABELS[text]();
  const separator = text.indexOf(':');
  const list = LIST_LABELS[text.slice(0, separator)];
  return separator > 0 && list ? list(text.slice(separator + 1)) : text;
}
export const atomsLabel = atoms => (Array.isArray(atoms) ? atoms : []).map(atomLabel).join(t('、'));

const agentName = id => agentLabel(getBootstrap()?.customize?.agents?.find(agent => agent.id === id)) || id || 'Agent';

const OPTION_LABELS = {
  'elevate-beyond-parent': { run: () => t('仅本次任务'), project: scope => (scope === 'chat' ? t('本对话 24 小时') : t('本项目 24 小时')), deny: () => t('拒绝') },
  'enable-own': { run: () => t('仅本次'), always: () => t('一直开启'), deny: () => t('拒绝') },
};
export function optionLabel(decision, option, projectOptionScope) {
  return OPTION_LABELS[decision]?.[option]?.(projectOptionScope) || option;
}

export function promptText(entry) {
  const capability = atomsLabel(entry.capabilities);
  const agent = agentLabel({ name: entry.agentName }) || agentName(entry.agentId);
  return entry.decision === 'elevate-beyond-parent'
    ? t('{agent} 需要『{capability}』，{parent} 没有这个能力', { agent, capability, parent: agentLabel({ name: entry.parentName }) || agentName(entry.parentAgentId) })
    : t('此 Agent（{agent}）需要『{capability}』', { agent, capability });
}

// A turn whose words leave something open asks for this message only, so it offers nothing longer.
function confirmCopy(topics) {
  if (!Array.isArray(topics) || !topics.length) return null;
  const media = topics.includes('media');
  return { title: media ? t('现在生成图片或音视频吗？') : t('这条消息可以联网吗？'),
    reason: media ? topics.includes('network') ? t('没能读懂这条消息是否要求生成、是否允许联网，所以先问你；生成可能产生费用，回答只对这条消息有效') : t('没能确认你是否要求生成，所以先问你；生成可能产生费用，回答只对这条消息有效')
      : t('没能确认这条消息是否不允许联网，所以先问你；回答只对这条消息有效') };
}

// A page read met an address on this machine or the local network (web/networkGuard.js).
function addressCopy(address) {
  if (!address?.host) return null;
  return { title: t('允许访问本机或局域网吗？'), reason: t('这个地址不在公网上，可能是你的路由器或本机上的服务。如果不是你要打开的，请拒绝'),
    lines: [address.url, t('目标：{target}', { target: `${address.host}:${address.port}` }),
      ...(address.addresses || []).filter(ip => ip !== address.host).map(ip => t('实际地址：{address}', { address: ip }))] };
}

const shortened = (text, max) => String(text).length > max ? String(text).slice(0, max) + '…' : String(text);

/**
 * The card for one queued task-scope request (plan A phase A4-1, 2026-11-04):
 * an internal member lists the gated tools it may need for this assignment and
 * the user allows them for this turn, this chat, or not at all. Same look and
 * actions as the tool permission dialog; the decision is posted by app.js.
 */
export function renderTaskScopePrompt(entry) {
  if (entry.schedule) return renderSchedulePrompt(entry);
  const requestId = escapeHtml(entry.requestId);
  const tools = Array.isArray(entry.toolIds) ? entry.toolIds.filter(id => typeof id === 'string') : [];
  const label = entry.label || t('执行成员');
  const address = addressCopy(entry.address);
  const confirm = address || confirmCopy(entry.confirm);
  return ui`
    <div class="tool-permission-backdrop task-scope-prompt-backdrop" role="dialog" aria-modal="true" aria-label="${escapeHtml(t('本次任务授权'))}">
      <div class="tool-permission-shell task-scope-prompt-shell" data-task-scope-request="${requestId}">
        <div class="tool-permission-header">
          <span class="tool-permission-icon">${icon.chip}</span>
          <div>
            <div class="tool-permission-title">${escapeHtml(confirm ? confirm.title : t('{label}需要以下工具', { label }))}</div>
            <div class="tool-permission-subtitle">${escapeHtml(confirm ? confirm.reason : t('一次决定本次任务里这些工具的使用；文件改动仍逐项确认'))}</div>
          </div>
        </div>
        <div class="tool-permission-body">
          <div class="tool-permission-tool-name">${escapeHtml(entry.agentId || 'Agent')} · ${escapeHtml(label)}</div>
          ${entry.task ? ui`<p class="page-kicker-tip">${escapeHtml(t('子任务：{task}', { task: shortened(entry.task, 400) }))}</p>` : ''}
          ${entry.confirmError ? ui`<div class="file-safety-warn" role="alert">${escapeHtml(entry.confirmError)}</div>` : ''}
          ${address ? ui`<pre class="tool-permission-args" data-local-address>${escapeHtml(address.lines.join('\n'))}</pre>` : ''}
          <ul class="task-scope-tools">${tools.map(id => ui`<li><code>${escapeHtml(id)}</code></li>`).join('')}</ul>
        </div>
        <div class="tool-permission-footer">
          <fieldset class="inline-actions permission-actions" ${entry.submitting ? 'disabled aria-busy="true"' : ''}>
            <button class="small-button is-primary" data-action="tool-permission-allow-task" data-request-id="${requestId}" data-tool-id="">${escapeHtml(t('本次任务允许'))}</button>
            <button class="small-button" data-action="tool-permission-deny" data-request-id="${requestId}" data-tool-id="">${escapeHtml(t('拒绝'))}</button>
            ${confirm && !address ? '' : ui`<button class="small-button" data-action="tool-permission-allow-session" data-request-id="${requestId}" data-tool-id="">${escapeHtml(t('本对话允许'))}</button>`}
          </fieldset>
        </div>
      </div>
    </div>
  `;
}

// The card for one new scheduled task: what it does, when, and what it may touch
// while nobody is there. A refusal reuses tool-permission-deny like the card above.
function renderSchedulePrompt(entry) {
  const requestId = escapeHtml(entry.requestId);
  const { title, prompt, when, firstRunAt, commands = [] } = entry.schedule;
  const fact = (label, value) => ui`<p class="page-kicker-tip"><strong>${escapeHtml(label)}</strong> ${escapeHtml(value)}</p>`;
  return ui`
    <div class="tool-permission-backdrop task-scope-prompt-backdrop" role="dialog" aria-modal="true" aria-label="${escapeHtml(t('创建定时任务'))}">
      <div class="tool-permission-shell task-scope-prompt-shell" data-task-scope-request="${requestId}" data-schedule-request>
        <div class="tool-permission-header">
          <span class="tool-permission-icon">${icon.chip}</span>
          <div>
            <div class="tool-permission-title">${escapeHtml(t('创建定时任务「{title}」？', { title }))}</div>
            <div class="tool-permission-subtitle">到时间后 Melo 会自己做，不再问你。</div>
          </div>
        </div>
        <div class="tool-permission-body">
          ${entry.confirmError ? ui`<div class="file-safety-warn" role="alert">${escapeHtml(entry.confirmError)}</div>` : ''}
          ${fact(t('多久一次：'), `${whenText(when)} · ${when.timeZone}`)}
          ${when.kind === 'once' ? '' : fact(t('第一次：'), momentText(firstRunAt, when))}
          <p class="page-kicker-tip"><strong>做什么：</strong></p>
          <pre class="tool-permission-args">${escapeHtml(prompt)}</pre>
          ${fact(t('能动什么：'), t('可以读取，也可以在自己的文件夹里写文件。删除、发送、付款和控制设备会停下来等你。'))}
          ${commands.length ? ui`<p class="page-kicker-tip"><strong>还会运行这些命令：</strong></p><pre class="tool-permission-args" data-schedule-commands>${escapeHtml(commands.join('\n'))}</pre>
            <p class="file-safety-warn">命令点名的文件改动后会再问你，但这些文件自己再加载的其他文件不会核对。</p>` : ''}
          <p class="page-kicker-tip">每天用量有上限，连续失败 3 次会自动暂停。Melo 关着时不会运行，错过的下次打开补一次。可以在「系统 → 定时任务」里暂停或删除。</p>
        </div>
        <div class="tool-permission-footer">
          <fieldset class="inline-actions permission-actions" ${entry.submitting ? 'disabled aria-busy="true"' : ''}>
            <button class="small-button is-primary" data-action="tool-permission-allow-task" data-request-id="${requestId}" data-tool-id="">创建</button>
            <button class="small-button" data-action="tool-permission-deny" data-request-id="${requestId}" data-tool-id="">不创建</button>
          </fieldset>
        </div>
      </div>
    </div>
  `;
}

/** The prompt card for one queued `capability_request` (kind 'capability'). */
export function renderCapabilityPrompt(entry) {
  const beyond = entry.decision === 'elevate-beyond-parent';
  const options = (Array.isArray(entry.options) ? entry.options : []).map(option => (typeof option === 'string' ? option : option?.id)).filter(Boolean);
  const titleId = `capability-prompt-title-${escapeHtml(entry.requestId)}`;
  const bodyId = `capability-prompt-body-${escapeHtml(entry.requestId)}`;
  const capability = atomsLabel(entry.capabilities);
  return ui`
    <div class="tool-permission-backdrop capability-prompt-backdrop" role="dialog" aria-modal="true" aria-labelledby="${titleId}" aria-describedby="${bodyId}">
      <div class="tool-permission-shell capability-prompt-shell" data-capability-request="${escapeHtml(entry.requestId)}">
        <div class="tool-permission-header">
          <span class="tool-permission-icon">${icon.chip}</span>
          <div>
            <div class="tool-permission-title" id="${titleId}">${beyond ? t('需要临时授权') : t('需要开启能力')}</div>
            <div class="tool-permission-subtitle">${beyond ? t('超出发起者的能力，仍在这个 Agent 自己的设置范围内') : t('这个 Agent 自己的设置没有开启这个能力')}</div>
          </div>
        </div>
        <div class="tool-permission-body" id="${bodyId}">
          <div class="tool-permission-tool-name">${escapeHtml(promptText(entry))}</div>
          <p class="page-kicker-tip">${escapeHtml(t('用于工具 {tool}', { tool: entry.toolId || '' }))}</p>
          ${entry.note || (!beyond && !options.includes('always')) ? `<p class="file-safety-warn capability-prompt-note">${escapeHtml(t('全局设置没有开启『{capability}』，项目设置不能单独开启；可以选择仅本次。', { capability }))}</p>` : ''}
          <p class="page-kicker-tip">${escapeHtml(beyond
            ? t('授权只对这个 Agent 有效，可在 Agent 设置或「系统 → 安全」里随时撤销；撤销从下一次工具调用起生效。')
            : entry.settingsScope === 'project'
              ? t('「一直开启」会修改这个 Agent 在本项目的设置；「仅本次」只在这次任务中有效。')
              : t('「一直开启」会修改这个 Agent 的全局设置；「仅本次」只在这次任务中有效。'))}</p>
          ${entry.error ? `<div class="file-safety-warn" role="alert">${escapeHtml(entry.error)}</div>` : ''}
        </div>
        <div class="tool-permission-footer">
          <fieldset class="inline-actions permission-actions" ${entry.submitting ? 'disabled aria-busy="true"' : ''}>
            <legend class="capability-sr-only">${t('选择授权范围')}</legend>
            ${options.map((option, index) => `<button type="button" class="small-button${index === 0 && option !== 'deny' ? ' is-primary' : ''}" data-action="capability-request-respond" data-request-id="${escapeHtml(entry.requestId)}" data-decision="${escapeHtml(option)}">${escapeHtml(optionLabel(entry.decision, option, entry.projectOptionScope))}</button>`).join('')}
          </fieldset>
        </div>
      </div>
    </div>
  `;
}

function grantScopeText(grant) {
  if (grant.scope === 'run') return grant.kind === 'enable-own' ? t('仅本次') : t('仅本次任务');
  return grant.scope === 'chat' ? t('本对话 24 小时') : t('本项目 24 小时');
}

/** «临时授权»: active grants, all Agents (Customize → Safety) or one Agent (its settings page). */
export function renderGrantList({ agentId = null } = {}) {
  ensureGrants();
  const grants = approvalsState.grants.filter(grant => !agentId || grant.agentId === agentId);
  const titleId = `capability-grants-title-${escapeHtml(agentId || 'all')}`;
  const rows = grants.map(grant => {
    const name = agentName(grant.agentId);
    const capability = atomsLabel(grant.atoms);
    const busy = Boolean(approvalsState.revoking[grant.id]);
    const expiry = grant.scope === 'run' ? t('任务结束时失效') : t('到期 {time}', { time: formatTime(grant.expiresAt) });
    const kind = grant.kind === 'enable-own' ? t('超出自身设置') : t('超出发起者');
    return `<li class="safety-rule-row capability-grant-row" data-grant-id="${escapeHtml(grant.id)}">
      <div class="safety-rule-main">
        <div class="safety-rule-op">${escapeHtml(name)} · ${escapeHtml(capability)}</div>
        <div class="list-row-meta">${escapeHtml(grantScopeText(grant))} · ${escapeHtml(expiry)} · ${escapeHtml(kind)}</div>
      </div>
      <button type="button" class="small-button is-danger" data-action="capability-grant-revoke" data-grant-id="${escapeHtml(grant.id)}" aria-label="${escapeHtml(t('撤销 {agent} 的『{capability}』临时授权', { agent: name, capability }))}" ${busy ? 'disabled aria-busy="true"' : ''}>${escapeHtml(busy ? t('撤销中…') : t('撤销'))}</button>
    </li>`;
  }).join('');
  return ui`
    <section class="capability-grants" aria-labelledby="${titleId}" aria-live="polite">
      <div class="header-row capability-grants-header">
        <h3 class="subsection-title capability-grants-title" id="${titleId}">临时授权</h3>
        <button type="button" class="small-button" data-action="capability-grants-refresh" ${approvalsState.grantsLoading ? 'disabled aria-busy="true"' : ''}>刷新</button>
      </div>
      <p class="page-kicker-tip">对话中临时允许的能力。任务结束、到期或撤销后失效；撤销从下一次工具调用起生效。</p>
      ${approvalsState.grantsError ? `<div class="alert compact-alert" role="alert">${escapeHtml(approvalsState.grantsError)}</div>` : ''}
      ${grants.length
        ? `<ul class="safety-rule-list capability-grant-list">${rows}</ul>`
        : `<p class="empty-state compact">${escapeHtml(agentId ? t('这个 Agent 还没有临时授权。') : t('还没有临时授权。'))}</p>`}
    </section>
  `;
}
