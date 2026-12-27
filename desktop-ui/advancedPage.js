import { hostedMcpPresets } from './settingsCatalog.js';
import { renderBehaviorSettings } from './behaviorSettings.js';
import { renderInterpretationSettings } from './interpretationSettings.js';
import { formatRelative, formatTime } from './format.js';
import {renderConnectorManagement} from './managementActions.js';
import {renderRetainedFiles} from './chatFiles.js';
import { t, ui } from './i18n.js';
import { renderMcpProblem, renderMcpServerSettings, renderNewMcpAgents } from './features/customize/mcpServerSettings.js';

/**
 * Advanced page renderer (Customize → Advanced).
 *
 * Lifted out of app.js so its branches — empty-state for each subsection,
 * error banner, the "Refresh" button label flip while loading, the lazy
 * first-fetch trigger — can be exercised by smoke tests under
 * `node --test`.  The body is byte-for-byte identical to the previous
 * inline version; the only changes are:
 *
 *   - `data` / `adv` / `escapeHtml` / `scheduleRefresh` arrive as
 *     explicit params instead of being closed over from app.js's
 *     module scope.  Logic is unchanged.
 *   - The lazy-fetch line `Promise.resolve().then(refreshAdvancedStatus)`
 *     is now `scheduleRefresh()`; callers wrap their async refresher
 *     however they like.  Net runtime behaviour is identical because
 *     the original line was already a fire-and-forget microtask.
 *
 * Tests in advancedPage.test.js cover the four subsections and the
 * loading / error transitions.
 */

/**
 * @param {Object} options
 * @param {Object} options.data            uiState.bootstrap shape (connectors[], …)
 * @param {Object} options.adv             uiState.advanced shape (loaded, loading,
 *                                         error, cliServers[])
 * @param {Function} options.escapeHtml    HTML-escape helper from app.js
 * @param {Function} options.scheduleRefresh fire-and-forget hook called once on
 *                                         the very first render (loaded=false &&
 *                                         loading=false && error=null) so the
 *                                         caller can kick its async refresher.
 * @param {string} [options.statePathHint] verified config path copied by the
 *                                         Copy-path button. Empty until runtime
 *                                         diagnostics resolves the active home.
 * @param {Array<{id: string, command?: string, args?: string[], description?: string,
 *                flag: string, enabled: boolean}>} [options.mcpPresets]
 *                                         Built-in MCP server presets (AntV chart,
 *                                         markdown→pdf, playwright).
 *                                         Each row renders as a toggle that flips
 *                                         the underlying `enable*Mcp` config flag.
 *                                         When omitted the section shows an
 *                                         empty-state.
 * @returns {string} HTML string for the Advanced pane.
 */
import { renderRuntimePanel } from './runtimePanel.js';

export function renderAdvancedPage({
  data,
  adv,
  escapeHtml,
  scheduleRefresh,
  statePathHint = '',
  mcpPresets = [],
  taskPanelHtml = '',
  approvalPanelHtml = '',
}) {
  // Lazy first fetch on initial render of this section.
  if (!adv.loaded && !adv.loading && !adv.error) {
    scheduleRefresh();
  }

  const externalMcps = (data.customize?.connectors || data.connectors || []).filter(c => c.type === 'external-mcp');

  const externalMcpRows = externalMcps.length === 0
    ? ui`<div class="empty-state compact">尚未添加外部连接器。</div>`
    : externalMcps.map(c => ui`
        <div class="list-row">
          <div class="thread-meta">
            <span class="chip ${c.config?.lastStatus === 'ok' ? 'is-accent' : ''}">${escapeHtml(t(({ ok: '连接正常', error: '连接失败', idle: '尚未检查' })[c.config?.lastStatus || 'idle'] || c.config.lastStatus))}</span>
            <span class="chip">${Number(c.config?.toolCount || 0)} 个工具</span>
            <span class="chip">${Number(c.config?.resourceCount || 0)} 份资源</span>
            <span class="chip">${Number(c.config?.promptCount || 0)} 个提示词</span>
            <span class="meta-label">${escapeHtml(formatRelative(c.lastCheckedAt, t('尚未检查')))}</span>
          </div>
          <div class="list-row-title">${escapeHtml(c.name)}</div>
          <div class="list-row-meta">${escapeHtml(c.config?.endpoint || '')}</div>
          ${renderConnectorManagement(c,escapeHtml)}
          <div class="inline-actions">
            <button class="small-button" type="button" data-action="ping-connector" data-connector-id="${escapeHtml(c.id)}">
              检查连接
            </button>
          </div>
        </div>
      `).join('');

  const loginBlock=name=>{
    const state=adv.platformLogin?.[name];if(!state) return '';
    const label=({scan:'请用平台 App 扫码，然后检查登录状态',authenticated:'已登录',expired:'二维码已过期',login_required:'尚未登录'})[state.status];
    const src=state.time>Date.now()-180000 && typeof state.image==='string' && /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(state.image)?state.image:null;
    return escapeHtml(t(label||'未连接'))+(src?`<div><img width="200" height="200" alt="${escapeHtml(t('登录二维码'))}" src="${escapeHtml(src)}"></div>`:'');
  };
  // A remote service that wants the user's own sign-in (src/mcp/login). The page is the service's; Melo never sees the password.
  const signInProblems = { denied: '你在登录页面上没有同意授权。', expired: '登录超时了，请再试一次。', refused: '这个服务没有接受这次登录，请再试一次。', 'own-app': '这个服务不让 Melo 自动登记。请先在它的开发者网站注册一个应用，再填到下面。',
    'no-sign-in': '这个服务没有提供网页登录。如果它给了你 token，请换一个 ID 重新添加，并填上 token。', port: '本机的登录回调端口被别的程序占用，请关掉它再试。', address: '这个服务给出的登录地址不安全，已经停止。', unreachable: '连不上这个服务的登录地址，请稍后再试。', storage: '系统钥匙串没有响应，登录信息读不出来或存不进去。' };
  const signInBlock = name => {
    const signIn = adv.mcpStates?.[name]?.signIn;
    if (!signIn) return '';
    const button = (action, label) => `<button type="button" class="small-button" data-action="manage-mcp-sign-in" data-server-name="${escapeHtml(name)}" data-sign-in-action="${action}">${t(label)}</button>`;
    const actions = buttons => `<div class="inline-actions">${buttons}</div>`, page = adv.signInPages?.[name], leave = signIn.signedIn ? button('sign-out', '退出登录') : '';
    const now = { pending: () => ui`<div class="list-row-meta">请在浏览器里完成登录。</div>${page ? ui`<div class="list-row-meta"><a href="${escapeHtml(page)}" target="_blank" rel="noopener noreferrer">打开登录页面</a></div>` : ''}${actions(button('cancel', '取消登录'))}`,
      needed: () => actions(button('start', '登录') + leave), more: () => ui`<div class="list-row-meta">已登录。有的操作还需要更多权限，再登录一次并同意就能用。</div>${actions(button('start', '登录') + leave)}`,
      'signed-in': () => ui`<div class="list-row-meta">已登录</div>${actions(button('sign-out', '退出登录'))}` }[signIn.status]?.() || '';
    return `<div data-mcp-sign-in="${escapeHtml(signIn.status)}" data-neural-key="mcp-sign-in"><div aria-live="polite">${signIn.revocation === 'unconfirmed' ? ui`<div class="list-row-meta">已在本机退出登录，服务端是否撤销授权尚未确认。请在该服务中检查。</div>` : ''}${signIn.problem ? ui`<div class="list-row-meta">${t(signInProblems[signIn.problem] || signInProblems.unreachable)}</div>` : ''}${now}</div>
      ${signIn.callbackUrl ? ui`<details data-mcp-app ${signIn.problem === 'own-app' ? 'open' : ''}><summary>用自己注册的应用登录</summary>
        <div class="list-row-meta">有的服务要求先注册应用。注册时把回调地址填成：<code>${escapeHtml(signIn.callbackUrl)}</code></div>
        <label class="label"><span>应用 ID（Client ID）</span><input name="clientId" autocomplete="off" value="${escapeHtml(signIn.clientId)}" class="input"></label>
        <label class="label"><span>应用密钥（Client Secret）</span><input name="clientSecret" type="password" data-neural-key="mcp-secret-${escapeHtml(signIn.clientId || '')}-${signIn.hasSecret ? 'yes' : 'no'}" data-saved="${signIn.hasSecret ? 'yes' : 'no'}" autocomplete="off" placeholder="${signIn.hasSecret ? escapeHtml(t('已保存')) : ''}" class="input"></label>
        <label class="label"><span>权限范围（可不填）</span><input name="scope" autocomplete="off" value="${escapeHtml(signIn.scope)}" class="input"></label>
        ${actions(button('app', '保存'))}</details>` : ''}</div>`;
  };
  const socialName = name=>['melo-xiaohongshu','melo-douyin'].includes(name);
  // The server reports five states (src/mcp/manager.js). A service that failed
  // to start used to read "未连接", the same as one the user had disconnected.
  const mcpStatusText = name => adv.cliServers.includes(name)
    ? t('已连接')
    : adv.mcpStates?.[name]?.signIn?.status === 'needed' ? t('需要登录')
    : t(({ connecting: '正在连接', reconnecting: '正在重新连接', unavailable: '连接失败' })[adv.mcpStates?.[name]?.status] || '未连接');
  const configuredNames=[...new Set([...adv.cliServers,...(data.customize?.mcpAuthSurface || []).filter(s=>s.enabled).map(s=>s.id)])];
  const cliServerRows = configuredNames.length === 0
    ? ui`<div class="empty-state compact">没有运行中的 MCP 服务。</div>`
    : configuredNames.map(name => ui`
        <div class="list-row" data-neural-key="mcp-${escapeHtml(name)}">
          <div class="list-row-title mono">${escapeHtml(name)}</div>
          ${socialName(name) && adv.cliServers.includes(name) ? ui`<div data-platform-panel>
            <button type="button" class="small-button" data-action="manage-platform-login" data-server-name="${escapeHtml(name)}" data-login-action="start">扫码登录</button>
            <button type="button" class="small-button" data-action="manage-platform-login" data-server-name="${escapeHtml(name)}" data-login-action="status">检查登录状态</button>
            <div aria-live="polite" data-platform-status>${loginBlock(name)}</div></div>` : ''}
          <div class="list-row-meta" data-mcp-status="${escapeHtml(adv.cliServers.includes(name)?'connected':(adv.mcpStates?.[name]?.status||'disconnected'))}">${mcpStatusText(name)}</div>
          ${adv.cliServers.includes(name) ? '' : renderMcpProblem(adv.mcpStates?.[name]?.problem)}
          ${signInBlock(name)}
          ${adv.mcpStates?.[name]?.missingVariables?.length ? ui`<div class="list-row-meta" data-mcp-missing>没有传给它的环境变量：<code>${escapeHtml(adv.mcpStates[name].missingVariables.join(', '))}</code></div><div class="list-row-meta">需要的话，在 config.json 中这个服务的 inheritEnv 里加上名字。</div>` : ''}
          ${adv.mcpStates?.[name]?.skippedTools?.length ? ui`<details data-mcp-skipped><summary>有 ${adv.mcpStates[name].skippedTools.length} 个工具的定义写错了，没有载入。其他工具照常可用。</summary>${adv.mcpStates[name].skippedTools.map(tool => `<div class="list-row-meta"><code>${escapeHtml(tool.name || t('未命名'))}</code> ${escapeHtml(tool.reason)}</div>`).join('')}</details>` : ''}
          ${adv.mcpStates?.[name]?.tools?.length?`<details><summary>${t('工具')} (${adv.mcpStates[name].tools.length})</summary><code>${adv.mcpStates[name].tools.map(escapeHtml).join(', ')}</code></details>`:''}
          ${renderMcpServerSettings((data.customize?.mcpAuthSurface || []).find(server => server.id === name), data.customize?.mcpAgents)}
          <div class="inline-actions">
            <button class="small-button" type="button" data-action="${adv.cliServers.includes(name)?'disconnect-mcp-server':'manage-reconnect-mcp'}" data-server-name="${escapeHtml(name)}">
              ${adv.cliServers.includes(name)?t('断开连接'):t('重新连接')}
            </button>
          </div>
        </div>
      `).join('');

  const errorBlock = adv.error
    ? ui`<div class="alert compact-alert">${escapeHtml(adv.error)}</div>`
    : '';

  // Built-in MCP server presets (browser automation + AntV chart +
  // markdown→pdf).  Each row renders as a "list-row" with a toggle so
  // the user can flip the underlying enableXxxMcp config flag without
  // hand-editing config.json.  Per-agent whitelisting is a separate
  // surface in the Customize → Agents page.
  const presetRows = (mcpPresets || []).length === 0
    ? ui`<div class="empty-state compact">没有内置的 MCP 服务。</div>`
    : (mcpPresets || []).map(preset => {
        const enabled = Boolean(preset?.enabled);
        const cmdSummary = ['in-process','bundled-stdio'].includes(preset.transport) ? 'Melo MCP · '+preset.version : preset.transport==='managed-http' ? 'HTTP · '+preset.version : `${preset?.command || ''} ${(preset?.args || []).join(' ')}`.trim();
        const stateChip = ui`<span class="chip ${enabled ? 'is-accent' : ''}">${enabled ? t('已启用') : t('已停用')}</span>`;
        const buttonLabel = enabled ? t('停用此服务') : t('启用此服务');
        const buttonClass = `small-button${enabled ? ' is-danger' : ' is-primary'}`;
        return ui`
          <div class="list-row">
            <div class="thread-meta">
              ${stateChip}
              <span class="meta-label">配置项：<code>${escapeHtml(preset?.flag || '')}</code></span>
            </div>
            <div class="list-row-title mono">${escapeHtml(preset?.id || t('未命名'))}</div>
            <div class="list-row-meta">${escapeHtml(t(preset?.description || ''))}</div>
            <div class="list-row-meta mono">${escapeHtml(cmdSummary)}</div>
            <div class="inline-actions">
              <button class="${buttonClass}"
                      type="button"
                      data-action="toggle-mcp-preset"
                      data-preset-id="${escapeHtml(preset?.id || '')}"
                      data-preset-flag="${escapeHtml(preset?.flag || '')}"
                      data-next-enabled="${enabled ? '0' : '1'}">
                ${buttonLabel}
              </button>
            </div>
          </div>
        `;
      }).join('');

  return ui`
    <div class="customize-pane page-advanced">
      <div class="detail-card">
        <div class="header-row">
          <div>
            <h1 class="page-title compact">
              工具与任务
              <span class="chip">本机工作空间</span>
            </h1>
            <p class="page-kicker">
              查看哪些能力可用、哪些连接需要处理。技术参数和扩展管理收在下方。
            </p>

          </div>
          <div class="inline-actions">
            <button class="small-button" type="button" data-action="refresh-advanced-status">
              ${adv.loading ? t('检查中…') : t('刷新状态')}
            </button>
          </div>
        </div>

        ${errorBlock}
        ${renderBehaviorSettings(data.settings?.config || {})}
        ${renderInterpretationSettings(data.settings?.config || {})}
        ${taskPanelHtml}
        ${approvalPanelHtml}
        <button class="small-button" data-action="manage-session-permissions">对话工具授权</button>
        ${renderRuntimePanel(adv.diagnostics, escapeHtml)}
        ${renderRetainedFiles(adv.retainedFiles,escapeHtml)}

        <details class="quality-details"><summary>扩展与连接管理</summary>
        <div class="subsection">
          <div class="header-row">
            <h3 class="subsection-title">内置 MCP 服务</h3>
            <span class="meta-label">${(mcpPresets || []).filter(p => p?.enabled).length} / ${(mcpPresets || []).length} 已启用</span>
          </div>
          <p class="page-kicker-tip">
            公开平台读取工具默认对所有 Agent 开放，可在 Agent 设置里单独关闭。
          </p>
          <div class="list-stack">
            ${presetRows}
          </div>
        </div>

        <div class="subsection">
          <div class="header-row">
            <h3 class="subsection-title">自定义 HTTP 连接器</h3><button class="small-button" data-action="manage-new-connector">新增连接器</button>
            <span class="meta-label">${externalMcps.length} 个已配置</span>
          </div>
          <div class="list-stack">
            ${externalMcpRows}
          </div>
        </div>

        <div class="subsection">
          <div class="header-row">
            <h3 class="subsection-title">MCP 服务（stdio / HTTP）</h3>
            <span class="meta-label">${adv.cliServers.length} 个运行中</span>
          </div>
          <div class="inline-actions">
            <button class="small-button" type="button" data-action="reload-mcp-servers">全部重新连接</button>
          </div>
          <div class="list-stack">
            ${cliServerRows}
            <details data-mcp-setup><summary>添加 HTTP MCP 服务</summary>
              <label>ID <input name="name" autocomplete="off"></label>
              <label>URL <input name="url" type="url" list="mcp-hosted-urls" placeholder="https://example.com/mcp"></label>
              <datalist id="mcp-hosted-urls">${Object.entries(hostedMcpPresets).map(([name, url]) => `<option value="${escapeHtml(url)}">${escapeHtml(name)}</option>`).join('')}</datalist>
              <label>Bearer token <input name="bearer" type="password" autocomplete="off"></label>
              ${renderNewMcpAgents(data.customize?.mcpAgents)}
              <button type="button" class="small-button" data-action="manage-add-http-mcp">保存并连接</button>
            </details>
          </div>
        </div>

        </details>
        <details class="quality-details"><summary>技术详情</summary>            <p class="page-kicker page-kicker-tip">
              ${statePathHint ? ui`配置文件：<code>${escapeHtml(statePathHint)}</code>
              <button class="ghost-link" type="button"
                      data-action="copy-melo-state-path"
                      data-path="${escapeHtml(statePathHint)}">
                复制路径
              </button>` : t('刷新后显示配置文件路径。')}
            </p>
        </details>
      </div>
    </div>
  `;
}
