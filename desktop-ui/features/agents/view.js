import { AGENT_LOOP_CONTRACT as C } from '../../../shared/agent/loopContract.js';
import { userFacingAgents, isRetiredAgentId } from '../../../src/shared/userAgents.js';
import { TASK_EVALUATION_POLICY } from '../../../shared/agent/taskEvaluation.js';
// Agent settings renderers (architecture plan P2b, 2026-10-19): the Agent
// page, the shared editor (workbench) with persona, capability/collaboration
// and channel sections, and the channel runtime card. Moved out of
// desktop-ui/app.js byte-for-byte first; they now read the feature's own state
// and the bootstrap through the context. DOM, classes, data-attributes, ids
// and action names are unchanged.
import { t, ui, term } from '../../i18n.js';
import { renderAgentAvatar } from '../../agentAvatar.js';
import { renderCapabilityChoices } from './capabilityChoices.js';
import { renderJobModelChoices, JOB_MODEL_ROLES } from './jobModelChoices.js';
import { MEMBER_LIMIT_FLOORS, memberWorkTokens, memberWrapUpSeconds } from './memberLimits.js';
import { formatNumber } from '../../format.js';
import { getBootstrap, activeProject, isAgentChannelAvailable, escapeHtml, icon, renderCapabilityGrants } from './context.js';
// renderCapabilityGrants (the approvals feature's «临时授权» list) sits after the
// form: the settings editor keeps form controls read-only until editing, and
// revoking a grant must never wait for an edit.
import { agentsState } from './state.js';
import { selectedAgentProfile, selectedAgentScope, agentDraftFor, agentSecretVisibilityKey } from './controller.js';

function formatRuntimeTimestamp(value, fallback = 'Not yet') {
  if (!value) {
    return fallback;
  }

  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    return fallback;
  }

  const diffMs = Math.max(0, Date.now() - parsed);
  const diffSeconds = Math.round(diffMs / 1000);
  if (diffSeconds < 5) {
    return 'Just now';
  }
  if (diffSeconds < 60) {
    return `${diffSeconds}s ago`;
  }

  const diffMinutes = Math.round(diffSeconds / 60);
  if (diffMinutes < 60) {
    return `${diffMinutes}m ago`;
  }

  const diffHours = Math.round(diffMinutes / 60);
  if (diffHours < 24) {
    return `${diffHours}h ago`;
  }

  const diffDays = Math.round(diffHours / 24);
  return `${diffDays}d ago`;
}

function renderChannelRuntimeMetric(label, value) {
  return ui`
    <div class="agent-runtime-metric">
      <div class="agent-runtime-metric-label">${escapeHtml(label)}</div>
      <div class="agent-runtime-metric-value">${escapeHtml(value || '—')}</div>
    </div>
  `;
}

function renderChannelRuntimeCard(channel) {
  const incomingPreview = channel?.lastIncomingPreview || '';
  const replyPreview = channel?.lastReplyPreview || '';

  return ui`
    <div class="agent-channel-runtime">
      <div class="agent-editor-header">
        <div class="agent-editor-heading">
          <div class="meta-block-label">Runtime</div>
          <div class="list-row-meta">Live polling and recent channel activity for this agent.</div>
        </div>
        <span class="chip ${channel?.statusLabel === 'Polling live' ? 'is-accent' : ''}">
          ${escapeHtml(channel?.runtimeLabel || 'Disabled')}
        </span>
      </div>
      <div class="agent-channel-runtime-grid">
        ${renderChannelRuntimeMetric('Bot', channel?.botLabel || 'Unknown bot')}
        ${renderChannelRuntimeMetric('Status', channel?.statusLabel || 'Not checked')}
        ${renderChannelRuntimeMetric('Last checked', channel?.lastCheckedLabel || formatRuntimeTimestamp(channel?.lastCheckedAt))}
        ${renderChannelRuntimeMetric('Last poll', channel?.lastPolledLabel || formatRuntimeTimestamp(channel?.lastPolledAt, 'No recent poll'))}
        ${renderChannelRuntimeMetric('Last incoming', channel?.lastIncomingLabel || formatRuntimeTimestamp(channel?.lastIncomingAt, 'No incoming messages yet'))}
        ${renderChannelRuntimeMetric('Last reply', channel?.lastReplyLabel || formatRuntimeTimestamp(channel?.lastReplyAt, 'No replies sent yet'))}
      </div>
      ${
        incomingPreview || replyPreview
          ? ui`
            <div class="agent-runtime-preview-stack">
              ${
                incomingPreview
                  ? ui`
                    <div class="agent-runtime-preview-card">
                      <div class="agent-runtime-preview-label">Last incoming</div>
                      <div class="agent-runtime-preview-copy">${escapeHtml(incomingPreview)}</div>
                    </div>
                  `
                  : ''
              }
              ${
                replyPreview
                  ? ui`
                    <div class="agent-runtime-preview-card">
                      <div class="agent-runtime-preview-label">Last reply</div>
                      <div class="agent-runtime-preview-copy">${escapeHtml(replyPreview)}</div>
                    </div>
                  `
                  : ''
              }
            </div>
          `
          : ''
      }
    </div>
  `;
}

function renderAgentCapabilities(selected,draft) {
  const c=draft?.capabilities || selected.capabilities || selected.capabilityMigration?.proposed;
  if (!c) return '';
  const value=k=>draft?.['cap_'+k] ?? c[k];
  const collaboration=draft?.collaboration || selected.collaboration || {};
  // The saved cap, never a half-typed draft: the sentence below is not repainted while typing.
  const memberTotal=Math.max(MEMBER_LIMIT_FLOORS.maxTokens,Number.isInteger(collaboration.maxTokens)?collaboration.maxTokens:32000);
  // One visible switch for delegation. Execution requires both stored flags, so
  // older data where they disagree shows (and behaves) as off.
  const checked=k=>(value(k)===true||value(k)==='on')&&(k!=='delegate'||draft?.['cap_delegate']!==undefined||collaboration.canDelegate===true);
  const pending=selected.pendingCapabilityChange;
  const settingText=value=>typeof value==='boolean'?t(value?'开启':'关闭'):Array.isArray(value)?value.join(', '):String(value);
  const pendingChanges=pending ? [
    ...Object.entries(selected.capabilityLabels||{}).filter(([key])=>pending.requested.capabilities[key]&&!selected.capabilities?.[key]).map(([,label])=>label),
    ...[['mcpServers','MCP 服务'],['skills','技能'],['connectors','连接器']].flatMap(([key,label])=>pending.requested.capabilities[key].filter(id=>!selected.capabilities?.[key]?.includes(id)).map(id=>`${t(label)}: ${id}`)),
    ...[['maxTaskIterations','任务执行轮数'],['delegateTargets','委派对象'],['maxDelegationDepth','委派深度'],['maxIterations','成员轮数'],['maxTokens','成员 token 上限'],['timeoutMs','成员超时（毫秒）'],['jobModels','岗位模型']].filter(([key])=>JSON.stringify(pending.baseline.current.collaboration[key])!==JSON.stringify(pending.requested.collaboration[key])).map(([key,label])=>`${t(label)}: ${settingText(pending.baseline.current.collaboration[key])} → ${settingText(pending.requested.collaboration[key])}`),
    ...[['projects','项目指引'],['knowledge','共享知识'],['memory','记忆']].filter(([key])=>pending.baseline.current.contextSources[key]!==pending.requested.contextSources[key]).map(([,label])=>`${t(label)}: ${t('开启')}`),
  ] : [];
  return ui`<details class="agent-settings-section agent-capabilities" data-agent-section="${selected.id}:capabilities" ${pending || !selected.capabilities || agentsState.agentOpenSections[`${selected.id}:capabilities`] ? 'open' : ''}><summary>能力范围与协作</summary><p>关闭的能力在需要用到时会先询问你，可以只开启这一次；没有得到允许就不会执行。MCP 服务可自行执行命令，请只授权可信服务。</p><p>${escapeHtml(t('「联网」包含网页搜索和读取网页；本机定位在下方「这台电脑上」单独开启，并且需要这里的「联网」同时开启。'))}</p><p>这些能力只约束这个 Agent 在电脑上的执行。手机上的联网、生成图片和手机数据，在手机的 Agent 页“这台手机上”单独设置。</p>
    ${selected.editingScope==='project'?`<p>${escapeHtml(t('项目能力与协作设置只能收紧全局设置；需要更多能力时，请先编辑此 Agent 的全局设置。'))}</p>`:''}
    ${pending?`<section role="status" aria-live="polite"><strong>${escapeHtml(t('同步权限变更待桌面确认'))}</strong><p>${escapeHtml(t('收紧部分已生效。以下新增能力及协作、上下文变更尚未生效：'))}</p><p>${escapeHtml(pendingChanges.join('、')||t('协作或上下文设置'))}</p><button type="button" class="small-button" data-action="confirm-agent-settings" data-id="${escapeHtml(pending.id)}" data-expected="${escapeHtml(pending.fingerprint)}" data-accept="true" ${!selected.capabilities?'disabled':''}>${escapeHtml(t('确认应用同步设置'))}</button><button type="button" class="small-button" data-action="confirm-agent-settings" data-id="${escapeHtml(pending.id)}" data-expected="${escapeHtml(pending.fingerprint)}" data-accept="false">${escapeHtml(t('拒绝放宽，保留当前权限'))}</button></section>`:''}
    <input type="hidden" name="capabilityVersion" value="1">
    ${!selected.capabilities?ui`<p>迁移预览：${escapeHtml(selected.capabilityMigration.note)}</p><p>将失去的工具：${escapeHtml([...selected.capabilityMigration.lostTools,...(selected.capabilityMigration.lostActions||[])].join(', ') || t('无'))}</p><input type="hidden" name="capabilityMigrationExpected" value="${escapeHtml(selected.capabilityMigration.fingerprint)}"><label><input type="checkbox" name="confirmCapabilityMigration" ${draft?.confirmCapabilityMigration==='on'?'checked':''}>确认应用这份能力配置；保存后生效</label>`:''}
    <div class="agent-capability-flags">${Object.entries(selected.capabilityLabels || {}).map(([key,label])=>`<label class="label"><input type="checkbox" name="cap_${key}" ${checked(key)?'checked':''}>${escapeHtml(t(label))}</label>`).join('')}</div>
    <div class="agent-settings-grid">${[['skills','技能白名单'],['mcpServers','MCP 服务白名单'],['connectors','连接器白名单']].map(([key,label])=>renderCapabilityChoices('cap_'+key,label,value(key),key==='skills'?(selected.capabilityOptions || []).map(o=>({...o,switchedOff:o.enabled===false})):key==='mcpServers'?(getBootstrap().customize.mcpAuthSurface || []).map(o=>({...o,unavailable:!o.enabled})):getBootstrap().customize.connectors.filter(o=>o.type==='external-mcp').map(o=>({...o,switchedOff:o.enabled===false})),escapeHtml)).join('')}</div>
    <p>${escapeHtml(t('开启“委派”后，这个 Agent 可以把任务交给下面勾选的 Agent，也可以发起多 Agent 协作；没勾选的 Agent 不能被委派或组队。'))}</p>
    <div class="agent-settings-grid">
    ${renderCapabilityChoices('delegateTargets','委派对象',(draft?.delegateTargets ?? collaboration.delegateTargets ?? []).filter(id=>!isRetiredAgentId(id)),userFacingAgents(getBootstrap().customize.agents).filter(a=>a.id!==selected.id),escapeHtml)}
    ${[['maxTaskIterations','任务执行轮数',C.loop.maxIterations,C.guardLimits.maxRounds],['maxDelegationDepth','委派深度',1,3],['maxIterations','成员轮数',C.delegationLimits.iterations,20],['maxTokens','成员 token 上限',32000,200000,MEMBER_LIMIT_FLOORS.maxTokens],['timeoutMs','成员超时（毫秒）',180000,900000,MEMBER_LIMIT_FLOORS.timeoutMs]].map(([key,label,fallback,max,min])=>`<label class="label">${escapeHtml(t(label))}<input class="config-input" type="number" min="${key === 'maxTaskIterations' ? C.loop.minIterations : min || 1}" max="${max}" name="${key}" value="${escapeHtml(String(draft?.[key]??collaboration[key]??fallback))}"></label>`).join('')}
    </div><p>${escapeHtml(t('「成员轮数」「成员 token 上限」「成员超时」限制的是这个 Agent 自己被委派或加入团队时的一次运行，主 Agent 自动分派的内部成员不使用这三项；「委派深度」按整条委派链计算，链上每个 Agent 的设置取最小值。'))}</p><p>${escapeHtml(t('成员 token 上限和成员超时都是整次运行的总量，其中一部分留给收尾交回：上限 {total} 时约 {work} 可用于工作本身，超时里有 {seconds} 秒留给收尾。', { total: formatNumber(memberTotal), work: formatNumber(memberWorkTokens(memberTotal)), seconds: memberWrapUpSeconds() }))}</p><p>${escapeHtml(t('内部岗位模型'))}</p><p>${escapeHtml(t('按岗位选择模型连接，留空跟随对话；只影响内部成员，不改审批与能力范围；只保存在这台电脑上，不同步。'))}</p><div class="agent-settings-grid">${renderJobModelChoices(Object.fromEntries(JOB_MODEL_ROLES.map(([role])=>[role,draft?.['jobModel_'+role] ?? collaboration.jobModels?.[role] ?? ''])),getBootstrap()?.settings?.config?.llmConnections?.profiles || [],escapeHtml)}</div><p>检查不占执行轮数；到顶后会汇报进度。时间与 token 预算仍有效。</p><p>上下文来源</p><div class="agent-capability-flags">${[['projects','项目指引'],['knowledge','共享知识'],['memory','记忆']].map(([key,label])=>`<label class="checkbox-row"><input type="checkbox" name="context_${key}" ${(draft?.['context_'+key]!==undefined?draft['context_'+key]==='on':selected.contextSources?.[key]!==false)?'checked':''}>${escapeHtml(t(label))}</label>`).join('')}
  </div></details>`;
}

function renderAgentPersonaFields(selected, draft) {
  return ui`
    ${getBootstrap()?.syncPendingPersonas?.some(row => row.kind === 'agent' && row.id === selected.id || row.kind === 'project' && row.id === activeProject()?.id && selectedAgentScope() === 'project') ? ui`<p role="status" aria-live="polite">此 Agent 的新版人设尚未同步。全文已保留在本机，其他对话继续同步。</p>` : ''}
    ${!selected.capabilities ? ui`<p role="status" aria-live="polite">旧版权限待迁移</p>` : ''}
    <label class="label">Agent 名称<input class="config-input" name="name" value="${escapeHtml(draft?.name ?? selected.name ?? '')}" /></label>
    <label class="label">一句话定位<textarea class="textarea agent-control-editor" name="description" rows="2">${escapeHtml(draft?.description ?? selected.description ?? '')}</textarea></label>
    <label class="label">人设与工作要求<textarea class="textarea agent-content-editor" name="instructions" rows="7" placeholder="可分节填写身份、风格和补充要求。">${escapeHtml(draft?.instructions ?? selected.instructions ?? '')}</textarea></label>
    <div class="inline-actions agent-document-actions">
      <label class="small-button agent-file-button">导入 Markdown<input type="file" accept=".md,.txt,text/markdown,text/plain" data-agent-document="${escapeHtml(selected.id)}" /></label>
      <button class="small-button" type="button" data-action="export-agent-document" data-agent-id="${escapeHtml(selected.id)}">导出 Markdown</button>
      <span class="meta-label">导入后先预览，点击保存修改生效。</span>
    </div>`;
}

function renderAgentWorkbench(selected) {
  if (!selected) {
    return ui`<section class="surface-card"><div class="empty-state">新增 Agent，设置它的人设与能力。</div></section>`;
  }

  const project = activeProject();
  const scope = selectedAgentScope();
  const draft = agentDraftFor(selected);
  const formId = `agent-profile-form-${selected.id}`;
  const telegramChannel = draft?.channels?.telegram || selected.channels?.find?.(channel => channel.id === 'telegram') || selected.channels?.telegram || {};
  const discordChannel = draft?.channels?.discord || selected.channels?.find?.(channel => channel.id === 'discord') || selected.channels?.discord || {};
  const discordSecretVisible = Boolean(
    agentsState.agentSecretVisibility[agentSecretVisibilityKey(selected.id, 'discord')],
  );
  // Archived channels have no controls; their saved configuration stays in the draft.
  // The list follows src/shared/channelAvailability.js so archiving a transport
  // removes its tab, card and form inputs in one place.
  const VALID_CHANNEL_TABS = ['telegram', 'discord'].filter(id => isAgentChannelAvailable(id));
  const activeChannelTab = VALID_CHANNEL_TABS.includes(agentsState.agentChannelTab[selected.id])
    ? agentsState.agentChannelTab[selected.id]
    : (VALID_CHANNEL_TABS[0] || null);
  const channelTabDefs = [
    {
      id: 'telegram',
      label: 'Telegram',
      status: telegramChannel.statusLabel || telegramChannel.lastStatus || 'idle',
      connected: telegramChannel.lastStatus === 'connected',
      enabled: Boolean(telegramChannel.enabled),
    },
    {
      id: 'discord',
      label: 'Discord',
      status: discordChannel.statusLabel || discordChannel.lastStatus || 'idle',
      connected: discordChannel.lastStatus === 'connected',
      enabled: Boolean(discordChannel.enabled),
    },
  ];

  return ui`
    <section class="surface-card agent-workbench-card">
      <div class="agent-scope-row">
        <span class="meta-label">设置范围</span>
        <div class="chip-row">
          <button class="chip chip-button ${scope === 'global' ? 'is-accent' : ''}" type="button" data-action="switch-agent-scope" data-scope="global">全局默认</button>
          ${project ? ui`<button class="chip chip-button ${scope === 'project' ? 'is-accent' : ''}" type="button" data-action="switch-agent-scope" data-scope="project">${escapeHtml(project.name)}</button>` : ''}
        </div>
      </div>
      ${scope === 'project' && project ? ui`<p class="agent-section-note">在项目下保存，会为这个项目单独存一份本页的全部设置；之后再改全局默认，不会改到这个项目，点「恢复全局设置」才会重新跟随。</p>` : ''}

      <form
        id="${formId}"
        class="config-form"
        data-form="agent-profile-update"
        data-agent-id="${selected.id}"
      >
        <section class="agent-settings-section agent-identity-section">
        <div class="agent-avatar-editor">${renderAgentAvatar({...selected,...draft}, escapeHtml, 40)}<label class="small-button agent-file-button">上传头像<input type="file" accept="image/png,image/jpeg,image/webp" data-agent-avatar="${escapeHtml(selected.id)}" aria-label="上传Agent头像"></label>${agentDraftFor(selected)?.avatarData?ui`<button type="button" class="small-button" data-action="clear-agent-avatar" data-agent-id="${escapeHtml(selected.id)}">恢复默认</button>`:''}<span>头像只保存在 Melo，预览后点击保存修改生效。</span></div>
        ${renderAgentPersonaFields(selected, draft)}
        <label class="label">任务检索深度（本机）<select class="config-select" name="evaluationMode">${[['quick','快速'],['standard','标准'],['deep','深入']].map(([value,label])=>`<option value="${value}" ${(draft?.evaluationMode || TASK_EVALUATION_POLICY.defaultMode)===value?'selected':''}>${escapeHtml(t(label))}</option>`).join('')}</select></label>
        <p>${escapeHtml(t('调整模糊推荐的检索范围；明确数量和必要条件不变，不增加总预算。'))}</p>
        <label class="label">回复语言（本机）<select class="config-select" name="replyLanguage">${[['','跟随用户消息'],['zh','中文'],['en','English'],['ja','日本語'],['ko','한국어'],['es','Español']].map(([value,label])=>`<option value="${value}" ${draft?.replyLanguage===value?'selected':''}>${escapeHtml(t(label))}</option>`).join('')}</select></label>

        <label class="label">
          模型覆盖
          <input
            class="config-input"
            type="text"
            name="model"
            value="${escapeHtml(draft?.model || '')}"
            placeholder="留空使用全局模型"
          />
        </label>
        <p>直接和这个 Agent 对话时，对话里选的模型优先；它被委派或加入团队时使用这里的模型，留空则跟随发起对话的模型。</p>

        </section>
        ${renderAgentCapabilities(selected, draft)}

        <details class="agent-settings-section agent-channels" data-agent-section="${selected.id}:channels" ${agentsState.agentOpenSections[`${selected.id}:channels`] ? 'open' : ''}>
          <summary>语音与消息渠道</summary>
          <p class="agent-section-note">桌面的自动朗读和消息朗读按这里的模式、音色与风格进行；Telegram / Discord 语音回复使用同一套设置。风格要求只在「简短口述摘要」模式下生效；音色在对应引擎（Edge TTS、MiniMax）下生效。</p>
          <p class="agent-section-note">${
            VALID_CHANNEL_TABS.length
              ? 'Telegram 已归档，原有配置与历史对话保留。'
              : 'Telegram 与 Discord 已暂时归档：不轮询、不外发、不加入语音频道；原有 token、ID 与历史对话全部保留，恢复后无需重新配置。'
          }</p>
        <section class="selected-file-card agent-channel-voice">
                  <label class="label">
                    语音回复模式
                    <select class="config-select" name="voiceReplyMode">
                      <option value="summary" ${(draft?.voiceReplyMode || 'summary') === 'summary' ? 'selected' : ''}>简短口述摘要</option>
                      <option value="full" ${draft?.voiceReplyMode === 'full' ? 'selected' : ''}>朗读完整回复</option>
                      <option value="off" ${draft?.voiceReplyMode === 'off' ? 'selected' : ''}>不自动朗读</option>
                    </select>
                  </label>
                  <label class="label">
                    Edge TTS 音色
                    <input class="config-input" name="edgeTtsVoice" value="${escapeHtml(
                      draft?.edgeTtsVoice || '',
                    )}" placeholder="自动选择音色" />
                  </label>
                  <label class="label">
                    语音风格要求
                    <textarea class="textarea" name="voicePersonality" rows="3" placeholder="可选：语气、常用表达或语言要求">${escapeHtml(
                      draft?.voicePersonality || '',
                    )}</textarea>
                  </label>
        </section>

        <div class="agent-channel-tabs" role="tablist">
          ${channelTabDefs
            .filter(tab => isAgentChannelAvailable(tab.id))
            .map(
              tab => ui`
                <button
                  type="button"
                  role="tab"
                  class="agent-channel-tab ${activeChannelTab === tab.id ? 'is-active' : ''} ${tab.enabled ? 'is-enabled' : ''}"
                  data-action="switch-agent-channel-tab"
                  data-agent-id="${selected.id}"
                  data-channel-id="${tab.id}"
                  aria-selected="${activeChannelTab === tab.id ? 'true' : 'false'}"
                >
                  <span class="agent-channel-tab-label">${escapeHtml(tab.label)}</span>
                  <span class="agent-channel-tab-status ${tab.connected ? 'is-accent' : ''}">${escapeHtml(tab.status)}</span>
                </button>
              `,
            )
            .join('')}
        </div>

        <div class="agent-channel-panel">
          ${!isAgentChannelAvailable('discord') ? '' : ui`
                <section class="selected-file-card agent-channel-card" ${activeChannelTab === 'discord' ? '' : 'hidden'}>
                  <div class="agent-editor-header">
                    <div class="agent-editor-heading">
                      <div class="meta-block-label">Discord</div>
                      <div class="list-row-meta">通过 Bot token 连接此 Agent。</div>
                    </div>
                    <span class="chip ${discordChannel.lastStatus === 'connected' ? 'is-accent' : ''}">
                      ${escapeHtml(discordChannel.statusLabel || discordChannel.lastStatus || 'idle')}
                    </span>
                  </div>
                  <label class="checkbox-row">
                    <input type="checkbox" name="discordEnabled" ${discordChannel.enabled ? 'checked' : ''} />
                    <span>启用 Discord</span>
                  </label>
                  <label class="checkbox-row">
                    <input type="checkbox" name="discordVoiceReply" ${discordChannel.voiceReply ? 'checked' : ''} />
                    <span>文字回复后发送语音</span>
                  </label>
                  <div class="list-row-meta section-note">
                    上方语音设置应用于此 Agent。
                  </div>
                  <label class="label">
                    Bot token
                    <div class="secure-input-row">
                      <input class="config-input" type="${discordSecretVisible ? 'text' : 'password'}" name="discordBotToken" value="${escapeHtml(
                        discordChannel.botToken || '',
                      )}" placeholder="Discord bot token" />
                      <button
                        class="icon-toggle-button"
                        type="button"
                        data-action="toggle-agent-secret"
                        data-agent-id="${selected.id}"
                        data-channel-id="discord"
                        aria-label="${discordSecretVisible ? t('隐藏 Bot token') : t('显示 Bot token')}"
                        title="${discordSecretVisible ? t('隐藏 Bot token') : t('显示 Bot token')}"
                      >
                        ${discordSecretVisible ? icon.eyeOff : icon.eye}
                      </button>
                    </div>
                  </label>
                  <label class="label">
                    Discord 服务器 ID
                    <input class="config-input" type="text" name="discordGuildId" value="${escapeHtml(
                      discordChannel.guildId || '',
                    )}" placeholder="Discord guild id" />
                  </label>
                  <label class="label">
                    Discord 频道 ID
                    <input class="config-input" type="text" name="discordChannelId" value="${escapeHtml(
                      discordChannel.channelId || '',
                    )}" placeholder="Discord channel id" />
                  </label>
                  <label class="label">
                    允许私聊的用户 ID
                    <input class="config-input" type="text" name="discordAllowedSenderIds" value="${escapeHtml(
                      discordChannel.allowedSenderIds || '',
                    )}" placeholder="数字用户 ID，多个用逗号分隔" />
                  </label>
                  <div class="list-row-meta section-note">
                    只回复这些用户的私聊；留空则不回复任何私聊。其他人的私聊不保存、不回复。
                  </div>
                  ${
                    discordChannel.lastError
                      ? ui`<div class="list-row-meta danger-copy">${escapeHtml(discordChannel.lastError)}</div>`
                      : ''
                  }
                  ${renderChannelRuntimeCard(discordChannel)}
                  <div class="inline-actions">
                    <button class="small-button" type="button" data-action="test-agent-channel" data-channel-id="discord">
                      测试 Discord
                    </button>
                  </div>
                </section>
          `}

        </div>

        </details>
        <div class="inline-actions">
          ${
            scope === 'project' && selected.hasProjectOverride
              ? ui`
                <button
                  class="small-button"
                  type="button"
                  data-action="reset-project-agent-override"
                  data-agent-id="${selected.id}"
                >
                  恢复全局设置
                </button>
              `
              : ''
          }
        </div>
      </form>
      ${renderAgentDeviceSection(selected)}
      ${renderCapabilityGrants(selected.id)}
    </section>
  `;
}

// Per-Agent permissions for this computer (the phone's 这台手机上, 2026-10-22):
// saved at once through local preferences, never synced, outside the edit
// session. Today only location, which stays off until the user turns it on.
function renderAgentDeviceSection(selected) {
  const on = getBootstrap()?.settings?.localPreferences?.agentDevice?.[selected.id]?.location === true;
  return ui`<details class="agent-settings-section agent-device-section" data-agent-section="${selected.id}:device" ${agentsState.agentOpenSections[`${selected.id}:device`] ? 'open' : ''}><summary>${term('device')}</summary>
    <p>只在这台电脑上生效，立即保存，不同步；定位还需要上方能力范围里的「联网」开启。</p>
    <label class="checkbox-row"><input type="checkbox" data-action="toggle-agent-device-permission" data-agent-id="${escapeHtml(selected.id)}" data-permission="location" ${on ? 'checked' : ''}><span>定位</span></label>
    <p>需要时读取一次当前位置，用于“附近”“我在哪”这类问题；坐标取整到约 1 公里，首次使用时 macOS 会再询问一次。</p>
  </details>`;
}

function renderAgentPage() {
  const selected = selectedAgentProfile();
  return ui`
    <section class="page agent-page">
      <div class="page-grid agent-page-grid">
        <div class="header-row agent-page-header">
          <h1 class="page-title compact">Agent</h1>
          <div class="inline-actions">
            <select class="config-select agent-select" data-action="select-agent-profile" aria-label="选择 Agent">
              ${userFacingAgents(getBootstrap()?.customize?.agents || [], { keepId: selected?.id }).map(agent => ui`<option value="${agent.id}" ${selected?.id === agent.id ? 'selected' : ''}>${escapeHtml(agent.name)}${!agent.capabilities ? ' · '+t('旧版权限待迁移') : ''}</option>`).join('')}
            </select>
            <span class="agent-create-group" role="group" aria-label="${escapeHtml(t('新增 Agent'))}">
              <select class="config-select agent-create-base" data-agent-create-base aria-label="${escapeHtml(t('新 Agent 的起点'))}">
                <option value="" ${agentsState.agentCreateBase ? '' : 'selected'}>${escapeHtml(t('全部基础能力（推荐）'))}</option>
                ${userFacingAgents(getBootstrap()?.customize?.agents || []).map(agent => `<option value="${escapeHtml(agent.id)}" ${agentsState.agentCreateBase === agent.id ? 'selected' : ''}>${escapeHtml(t('基于「{name}」', { name: agent.name }))}</option>`).join('')}
              </select>
              ${agentsState.agentCreateBase ? `<label class="checkbox-row agent-create-persona"><input type="checkbox" data-agent-create-persona ${agentsState.agentCreateCopyPersona ? 'checked' : ''}>${escapeHtml(t('同时复制身份、人设与声音'))}</label>` : ''}
              <button class="small-button agent-create-button" type="button" data-action="create-custom-agent" ${agentsState.agentCreating ? 'disabled' : ''}>${agentsState.agentCreating ? t('正在创建…') : t('新增 Agent')}</button>
            </span>
          </div>
        </div>
        <p class="page-kicker-tip agent-create-hint">${escapeHtml(agentsState.agentCreateBase
          ? t('新 Agent 复制所选 Agent 的能力、协作与模型设置，之后两者各自独立；消息渠道和机器人令牌不会复制。')
          : `${t('新 Agent 默认开启全部基础能力（「联网」即可网页搜索）；委派需要单独开启。')}${t('已启用的技能和 MCP 服务也会默认带上；新的技能或 MCP 可随时在白名单里添加。')}`)}</p>
        <div class="agent-detail-column">${renderAgentWorkbench(selected)}</div>
      </div>
    </section>
  `;
}

export { renderAgentPage };
