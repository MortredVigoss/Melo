import { renderUsageBudget, editUsageBudget, usageBudgetPayload, renderUsageSummary, renderUsageReconcile, renderBilling, renderBillingActions, applyBillingTemplate } from './usageBudget.js';
import { escapeHtml } from './i18n.js';
import { t, ui } from './i18n.js';
import { EditSession, renderEditActions, paintEditActions } from './settingsEdit.js';
import { nameAndNote, settingRow } from './settingRow.js';
import { copyLinkText } from './linkActions.js';
import { connectionModelOptions, modelLabel } from './modelPresentation.js';

const editSession = new EditSession();
const state = { selected: '', draft: null, busy: false, message: '', oauth: null, conflict: false, returnTo: null, extras: {} };
const connections = config => config.llmConnections || { providers: [], profiles: [], activeId: '' };
function draftFor(config) {
  if (state.draft && (editSession.editing || editSession.status === 'saving' || state.busy)) return state.draft;
  const data = connections(config);
  if (!state.selected) {
    try {
      const last = globalThis.localStorage?.getItem('melo.lastSavedConnection');
      state.selected = data.profiles.find(p => p.id === last)?.id || '';
    } catch { /* The connection editor also works without browser storage. */ }
  }
  state.selected ||= data.activeId || (config.authMode === 'codex' ? 'chatgpt' : 'custom');
  const saved = data.profiles.find(p => p.id === state.selected);
  const provider = data.providers.find(p => p.id === (saved?.providerId || state.selected)) || data.providers[0];
  const legacy = !saved && !data.activeId && provider?.authMode === config.authMode &&
    (config.authMode === 'codex' || provider?.baseUrl === config.baseUrl);
  return state.draft = { ...provider, ...(legacy ? {model: config.model || provider.model} : {}), ...saved, ...state.extras[state.selected], id: state.selected, providerId: provider?.id, apiKey: '', revision: saved?.revision || 0 };
}
function freshProfile(config, providerId, id) {
  const data = connections(config);
  const provider = data.providers.find(p => p.id === providerId && p.authMode === 'api-key');
  const names = new Set(data.profiles.map(p => p.nameKey ? t(p.nameKey) : p.name));
  const base = t(provider.name);
  let name = base;
  for (let n = 2; names.has(name); n++) name = base + ' ' + n;
  return { ...provider, id, providerId, name,
    apiKey: '', revision: 0 };
}
export function editLlmConnection(target, config) {
  if (!target.closest?.('[data-llm-connections]')) return false;
  if (['llm-method', 'llm-select'].includes(target.dataset.action)) {
    const current = draftFor(config);
    if (editSession.dirty || editSession.status === 'saving' || state.busy) {
      state.message = t('请先保存或取消修改，再切换连接。');
      target.value = target.dataset.action === 'llm-method' ? current.authMode : state.selected;
      return true;
    }
    const data = connections(config);
    const id = target.dataset.action === 'llm-method'
      ? data.profiles.find(p => p.authMode === target.value)?.id || data.providers.find(p => p.authMode === target.value)?.id
      : target.value;
    if (!id) return true;
    editSession.cancel(); state.returnTo = null; state.selected = id; state.draft = null; state.message = '';
    if (!data.profiles.some(p => p.id === id) && data.providers.find(p => p.id === id)?.authMode === 'api-key') {
      state.returnTo = id; state.selected = 'key-' + crypto.randomUUID();
      state.draft = freshProfile(config, id, state.selected); editSession.begin();
    }
    return true;
  }
  if (target.dataset.usageCorrection) {
    const extra = state.extras[state.selected] ||= {};
    const correction = extra.usageCorrection ||= {};
    const field = target.dataset.usageCorrection;
    if (field === 'page') extra.usageCorrection = {page:target.value};
    else if (field === 'id' && correction.id !== target.value) extra.usageCorrection = {page:correction.page, id:target.value};
    else {
      correction[field] = target.type === 'checkbox' ? target.checked : target.value;
      if (field !== 'confirmed') correction.confirmed = false;
    }
    return true;
  }
  if (target.hasAttribute?.('data-billing-parameter')) { const extra=state.extras[state.selected] ||= {};let values={};try{values=JSON.parse(extra.billingParameters||'{}');}catch{};const key=target.dataset.billingParameter;values[key]=/^(?:minorAmount|startUnix|endUnix)$/.test(key) && target.value.trim()!=='' ? Number(target.value) : target.value;extra.billingParameters=JSON.stringify(values);return true;}
  if (target.hasAttribute?.('data-billing-parameters')) { (state.extras[state.selected] ||= {}).billingParameters=target.value;return true; }
  if (target.hasAttribute?.('data-billing-confirm')) { (state.extras[state.selected] ||= {}).billingConfirm=target.checked;return true; }
  if (!editSession.editing) return true;
  if (target.hasAttribute?.('data-billing-template')) { applyBillingTemplate(draftFor(config),target.value);editSession.change();return true; }
  if (target.dataset.action === 'llm-new-provider' && state.returnTo !== null) {
    if (state.draft.providerId !== target.value && connections(config).providers.some(p => p.id === target.value && p.authMode === 'api-key')) {
      state.draft = freshProfile(config, target.value, state.selected);
      state.message = ''; editSession.change();
    }
    return true;
  }
  if (target.dataset.action === 'llm-pick-model') {
    if (!target.value) { target.closest('[data-llm-connections]').querySelector('[name=model]')?.focus(); return true; }
    const input = target.closest('[data-llm-connections]').querySelector('[name=model]');
    input.value = target.value;
    return editLlmConnection(input, config);
  }
  if (editUsageBudget(draftFor(config), target)) { editSession.change(); state.message=t('有未保存的修改'); paintEditActions(target.closest('[data-llm-connections]').querySelector('.settings-edit-toolbar'),editSession,{prefix:'llm',disabled:state.busy}); return true; }
  if (target.dataset.modelCapability) {
    const draft = draftFor(config);
    draft.modelCapabilities = { ...draft.modelCapabilities, [draft.model]: { ...draft.modelCapabilities?.[draft.model] } };
    const entry = draft.modelCapabilities[draft.model], key = target.dataset.modelCapability;
    if (target.value === '') delete entry[key]; else entry[key] = target.value === 'true';
    editSession.change(); state.message = t('有未保存的修改'); paintEditActions(target.closest('[data-llm-connections]').querySelector('.settings-edit-toolbar'),editSession,{prefix:'llm',disabled:state.busy,saveDisabled:state.conflict}); return true;
  }
  if (['baseUrl','apiProtocol'].includes(target.name) && draftFor(config)[target.name] !== target.value) { draftFor(config).modelCapabilities={}; draftFor(config).modelMetadata={}; }
  if (target.name) { editSession.change(); draftFor(config)[target.name] = target.type === 'checkbox' ? target.checked : target.value; state.message = t('有未保存的修改'); const bar=target.closest('[data-llm-connections]').querySelector('.settings-edit-toolbar');paintEditActions(bar,editSession,{prefix:'llm',disabled:state.busy,saveDisabled:state.conflict}); }
  return true;
}

export function renderLlmConnections(config) {
  const data = connections(config);
  if (!data.providers.length) return '';
  const draft = draftFor(config);
  const saved = data.profiles.find(p => p.id === draft.id);
  const provider = data.providers.find(p => p.id === draft.providerId);
  const options = [...data.profiles.filter(p => (p.authMode || data.providers.find(v=>v.id===p.providerId)?.authMode) === provider.authMode).map(p => ({ id: p.id, name: `${p.nameKey ? t(p.nameKey) : p.name} · ${p.id === data.activeId ? t('当前使用') : t('已保存')}` })),
    ...data.providers.filter(p => p.id === draft.id && !data.profiles.some(s => s.id === p.id)).map(p => ({ id: p.id, name: t(p.name) }))];
  const disabled = state.busy ? 'disabled' : '';
  const fieldsDisabled = state.busy || !editSession.editing ? 'disabled' : '';
  const actionDisabled = state.busy || editSession.editing || !saved ? 'disabled' : '';
  const activateDisabled = actionDisabled || !saved?.model || provider.authMode === 'api-key' && !saved?.hasKey ? 'disabled' : '';
  const test = saved?.test;
  const creating = state.returnTo !== null;
  const active = data.activeId || (data.profiles.some(p => p.id === 'existing') ? 'existing' : '');
  const locked = state.busy || editSession.editing ? 'disabled' : '';
  const methods = [['codex','ChatGPT 账号登录'],['api-key','API Key'],['local','本地模型']].filter(([mode])=>data.providers.some(p=>p.authMode===mode));
  const row = (key, text, control, ...notes) => { const words = nameAndNote(text); return settingRow({ id: 'llm-' + key, label: words.label, notes: [...words.notes, ...notes], control }); };
  const field = (name, text, attributes, ...notes) => row(name, text, names => `<input class="config-input" name="${name}" ${names} ${attributes}>`, ...notes);
  const savedKey = saved?.hasKey && { text: '✓ ' + t('API Key 已保存') + (!saved.model ? ' · ' + t('选择或填写模型后即可使用这条连接。') : ''), attributes: 'data-saved-key role="status"' };
  return ui`<section class="surface-card settings-card llm-connections" data-llm-connections>
    <div class="header-row"><h2 class="pane-title">连接模型服务</h2></div>
    <div class="llm-connection-navigation">
      <div class="method-tabs" role="group" aria-label="连接方式">${methods.map(([mode,label])=>`<button type="button" data-rail-method="${mode}" aria-pressed="${provider.authMode===mode}" ${disabled}>${escapeHtml(t(label))}</button>`).join('')}</div>
      <label class="label">连接方式<select class="config-select llm-method-select" data-action="llm-method" aria-label="连接方式" ${disabled}>
        ${methods.map(([mode,label])=>`<option value="${mode}" ${provider.authMode===mode?'selected':''}>${escapeHtml(t(label))}</option>`).join('')}
      </select></label>
      ${provider.authMode === 'api-key' ? ui`<button type="button" class="small-button" data-action="llm-new" ${locked}>添加 API Key 连接</button>` : ''}
    </div>
    <div class="config-form llm-connection-body" data-neural-key="llm-${escapeHtml(draft.id)}-${escapeHtml(provider.id)}-${provider.authMode}" data-connection-method="${provider.authMode}">
      ${creating ? row('provider', t('模型平台'), names => `<select class="config-select" data-action="llm-new-provider" ${names}>${data.providers.filter(p=>p.authMode==='api-key').map(p=>`<option value="${escapeHtml(p.id)}" ${p.id===draft.providerId?'selected':''}>${escapeHtml(t(p.name))}</option>`).join('')}</select>`) : row('connection', t('选择连接'), names => `<select class="config-select" data-action="llm-select" ${names} ${disabled}>${options.map(p => `<option value="${escapeHtml(p.id)}" ${p.id === draft.id ? 'selected' : ''}>${escapeHtml(p.name)}</option>`).join('')}</select>`)}
      ${provider.authMode === 'codex' ? ui`<div class="llm-auth-card"><strong>${config.codexAuth?.loggedIn ? t('ChatGPT 已登录') : t('使用 ChatGPT 账号连接')}</strong><p class="list-row-meta">使用账号授权，无需填写 API Key。</p><button type="button" class="small-button ${config.codexAuth?.loggedIn ? '' : 'is-primary'}" data-action="llm-oauth" ${locked}>${config.codexAuth?.loggedIn ? t('重新登录 ChatGPT') : t('登录 ChatGPT')}</button></div>` : ''}
      ${renderEditActions(editSession,{prefix:'llm',disabled:state.busy,saveDisabled:state.conflict})}
      ${state.conflict ? ui`<p role="alert">此连接已在其他位置更新，当前草稿仍保留。请先载入最新配置，再重新编辑。</p><button type="button" class="small-button" data-action="llm-reload">放弃此草稿并载入最新配置</button>` : ''}
      ${editSession.editing ? '' : ui`<div class="connection-readout setting-row">
        <span>模型</span><strong>${escapeHtml(modelLabel(draft.model) || t('未选择'))}</strong>
      </div>`}
      <fieldset class="settings-connection-fields" ${fieldsDisabled}>
      ${provider.authMode !== 'codex' ? field('name', t('连接名称'), `maxlength="100" value="${escapeHtml(draft.name === provider.name ? t(draft.name) : draft.name || '')}"`) : ''}
      ${provider.authMode === 'codex' ? '' : savedKey && !editSession.editing ? settingRow({ id: 'llm-apiKey', tag: 'div', label: 'API Key', notes: [savedKey] })
        : field('apiKey', 'API Key' + (provider.authMode === 'local' ? t('（可选）') : ''), `type="password" autocomplete="off" value="${escapeHtml(draft.apiKey)}" placeholder="${escapeHtml(saved?.hasKey ? t('已保存；留空保留此连接的密钥') : t('只保存到本机'))}" ${disabled}`, savedKey)}
      ${provider.authMode !== 'codex' && savedKey && editSession.editing ? row('clearKey', t('清除此连接保存的密钥'), names => `<input type="checkbox" name="clearKey" ${names} ${draft.clearKey ? 'checked' : ''} ${disabled}>`) : ''}
      ${provider.authMode !== 'codex' ? field('baseUrl', t('服务地址'), `value="${escapeHtml(draft.baseUrl)}" ${disabled}`) : ''}
      ${provider.id === 'custom' ? row('apiProtocol', t('API 接口格式'), names => `<select class="config-select" name="apiProtocol" ${names} ${disabled}><option value="chat-completions" ${!['anthropic','responses'].includes(draft.apiProtocol) ? 'selected' : ''}>OpenAI Chat Completions</option><option value="responses" ${draft.apiProtocol === 'responses' ? 'selected' : ''}>OpenAI Responses</option><option value="anthropic" ${draft.apiProtocol === 'anthropic' ? 'selected' : ''}>Anthropic Messages</option></select>`) : ''}
      ${row('pick-model', t('选择模型'), names => ui`<select class="config-select" data-action="llm-pick-model" ${names}>${connectionModelOptions(config, draft).map(m => `<option value="${escapeHtml(m)}" ${m === draft.model ? 'selected' : ''}>${escapeHtml(modelLabel(m))} · ${escapeHtml(m)}</option>`).join('')}<option value="" ${!draft.model ? 'selected' : ''}>手动填写模型 ID</option></select>`)}
      <details class="model-id-disclosure" ${editSession.editing?'open':''}><summary>模型 ID</summary>
      ${field('model', t('模型 ID（可手动填写）'), `value="${escapeHtml(draft.model)}" placeholder="${escapeHtml(t(provider.modelHint) || t('填写模型 ID，或读取模型列表'))}" ${disabled}`)}
      </details>
      <details class="list-row-meta"><summary>模型能力</summary><p class="list-row-meta">模型能力按当前连接保存；自动读取目录或实测结果，未知能力不按名字推断。</p>
      ${[['vision','图片输入'],['reasoning','推理参数'],['imageGen','图片输出']].map(([key,label]) => row('capability-' + key, t(label), names => `<select class="config-select" data-model-capability="${key}" ${names}>${[['',t('自动（目录或实测）')],['true',t('支持')],['false',t('不支持')]].map(([v,name])=>`<option value="${v}" ${String(draft.modelCapabilities?.[draft.model]?.[key] ?? '')===v?'selected':''}>${escapeHtml(name)}</option>`).join('')}</select>`)).join('')}
      </details>${provider.authMode === 'api-key' ? renderUsageBudget(draft)+renderBilling(draft) : ''}</fieldset>${state.usage?.connectionId === draft.id ? renderUsageSummary(state.usage)+renderUsageReconcile(state.usage,actionDisabled,draft.usageCorrection || {}) : ''}<div class="inline-actions">
        ${provider.authMode === 'api-key' ? ui`<button type="button" class="small-button" data-action="llm-usage" ${actionDisabled}>查看用量</button>` : ''}
        <button type="button" class="small-button" data-action="llm-models" ${actionDisabled}>加载模型列表</button>
        <button type="button" class="small-button" data-action="llm-test" ${actionDisabled}>测试实际请求</button>
        <button type="button" class="small-button ${draft.id===active ? '' : 'is-primary'}" data-action="llm-activate" aria-pressed="${draft.id===active}" ${activateDisabled}>${draft.id===active ? t('当前默认连接') : t('设为默认连接')}</button>
        ${provider.oauth && provider.authMode !== 'codex' ? ui`<button type="button" class="small-button" data-action="llm-oauth" ${provider.id === 'chatgpt' ? locked : actionDisabled}>${provider.id === 'openrouter' ? t('用 OpenRouter 登录') : t('登录 ChatGPT')}</button>` : ''}
        ${saved && saved.id !== data.activeId ? ui`<button type="button" class="small-button" data-action="llm-remove" ${actionDisabled}>移除连接</button>` : ''}
      </div>
      <p role="status" aria-live="polite" class="llm-connection-status">${escapeHtml(state.message || (test ? test.ok ? t('请求成功 · {ms} ms · 请求模型：{requested} · 返回模型：{reported} · {at}', { ms: test.latencyMs, requested: test.requestedModel, reported: test.reportedModel || t('服务未提供'), at: test.testedAt }) : t('请求失败：{error} · {guidance}', { error: test.error, guidance: t(test.guidance || "") }) : t('尚未进行此连接的真实请求测试')))}</p>
      ${provider.authMode === 'api-key' ? renderBillingActions(draft,actionDisabled) : ''}
      <details class="llm-diagnostics"><summary>连接检查与能力说明</summary>
      <div class="inline-actions">
        <button type="button" class="small-button" data-action="llm-vision" ${actionDisabled}>测试图片识别</button>
        <button type="button" class="small-button" data-action="llm-search" ${actionDisabled} ${provider.authMode !== 'codex' && draft.apiProtocol !== 'responses' ? 'disabled' : ''}>验证 Hosted Search</button>
      </div>
      ${provider.id === 'openrouter' ? ui`<p class="list-row-meta">登录授权使用 OpenRouter 额度，也可直接填写 Key。不会使用你的 ChatGPT 或 Claude 订阅额度。</p>` : ''}

      <p class="list-row-meta">图片识别：${saved?.visionTest ? saved.visionTest.ok ? escapeHtml(t('已实测 · {model} · {at}', { model: saved.visionTest.requestedModel, at: saved.visionTest.testedAt })) : escapeHtml(t('测试未通过 · {error}', { error: saved.visionTest.error })) : escapeHtml(t('尚未实测；测试会发送一张本机生成的数字图，计入模型用量'))}</p>
      <p class="list-row-meta">Hosted Search：${saved?.searchTest ? saved.searchTest.ok ? escapeHtml(t('上次验证通过 · {model} · {at}', { model: saved.searchTest.requestedModel, at: saved.searchTest.testedAt })) : escapeHtml(t('尚未验证通过 · {error}', { error: saved.searchTest.error })) : escapeHtml(t('尚未验证；按钮会发送一次真实搜索请求，计入服务用量。验证绑定当前连接与凭证。'))}</p>
      </details>
      ${state.oauth ? ui`<div class="inline-actions"><button type="button" class="small-button" data-action="llm-open-oauth">打开授权页面</button><button type="button" class="small-button" data-action="llm-copy-oauth">复制授权链接</button><button type="button" class="small-button" data-action="llm-cancel-oauth">取消授权</button></div>` : ''}
      <details class="list-row-meta"><summary>平台能力说明</summary><p>这里连接模型接口。搜索、文件处理和其他工具仍由 Melo 调度；模型可用性以实际请求为准。Copilot、Gemini CLI、Kimi Code 的代理程序未作为模型通道接入。</p></details>
    </div>
  </section>`;
}

export async function handleLlmConnection(action, { config, api, render, refresh, openUrl, chatgptLogin }) {
  if (!action.startsWith('llm-')) return false;
  if (action === 'llm-open-oauth') { if (state.oauth) openUrl(state.oauth.url); return true; }
  if (action === 'llm-copy-oauth') { if (state.oauth) { try { await copyLinkText(state.oauth.url); state.message = t('授权链接已复制'); } catch { state.message = t('复制失败，请点击“打开授权页面”。'); } render(); } return true; }
  if (action === 'llm-cancel-oauth') {
    try {
      if (state.oauth) await api('/api/settings/llm/oauth/status', { method: 'POST', body: { id: state.oauth.id, cancel: true } });
      state.oauth = null; state.message = t('授权已取消');
    } catch { state.message = t('取消请求未送达，请重试；尚未完成的授权会自动过期。'); }
    render(); return true;
  }
  if (state.busy || action === 'llm-select') return true;
  if (action === 'llm-new') {
    if (editSession.editing) return true;
    state.returnTo = state.selected;
    state.selected = 'key-' + crypto.randomUUID();
    state.draft = freshProfile(config, 'openai', state.selected);
    state.conflict = false; state.message = ''; editSession.begin(); editSession.change(); render(); return true;
  }
  if(action==='llm-edit'){draftFor(config);editSession.begin();state.conflict=false;if(!connections(config).profiles.some(p=>p.id===state.selected))editSession.change();state.message='';render();return true;}
  if(action==='llm-cancel'){if(state.returnTo!==null){state.selected=state.returnTo;state.returnTo=null;}state.conflict=false;editSession.cancel();state.draft=null;globalThis.document?.querySelector('.settings-connection-fields')?.remove();state.message=t('已取消修改');render();return true;}
  if(action==='llm-reload') {
    state.busy=true;render();
    try { await refresh();editSession.cancel();state.draft=null;state.conflict=false;state.message=t('已载入最新配置，请重新编辑。');globalThis.document?.querySelector('.settings-connection-fields')?.remove(); }
    catch(error){state.message=t('读取失败，草稿保留：{error}',{error:error.message});}
    finally{state.busy=false;render();}
    return true;
  }
  if(action==='llm-save' && state.conflict)return true;
  if(action==='llm-save') { if(!editSession.start())return true; }
  else if(editSession.editing || (!connections(config).profiles.some(p=>p.id===state.selected) && !(action==='llm-oauth' && draftFor(config).providerId==='chatgpt'))) {state.message=t('请先点击编辑并保存连接，再执行此操作。');render();return true;}
  const draft = { ...draftFor(config) };
  state.busy = true; state.message = t('正在处理…'); render();
  try {
    if (action === 'llm-remove') {
      await api('/api/settings/llm/remove', { method: 'POST', body: { id: draft.id } }); state.draft = null; state.selected = ''; state.message = t('连接已移除');
    } else {
      if(action==='llm-save') {
        const saved = await api('/api/settings/llm/save', { method: 'POST', body: { ...draft, usageBudget: usageBudgetPayload(draft), billingConnector: draft.billingConnectorJSON === undefined ? draft.billingConnector : (draft.billingConnectorJSON.trim() === '{}' ? null : JSON.parse(draft.billingConnectorJSON)), modelCapability: draft.modelCapabilities?.[draft.model] || {} } });
        const updated = saved.profiles.find(p => p.id === draft.id);
        state.draft = { ...draft, ...updated, apiKey: '', billingKey: '', clearBillingKey: false, clearKey: false };
        try { globalThis.localStorage?.setItem('melo.lastSavedConnection', draft.id); } catch { /* Best-effort navigation preference. */ }
        state.returnTo = null; editSession.saved();
      }
      if (action==='llm-usage-reconcile') { const correction=draft.usageCorrection || {};if(correction.cost==null || String(correction.cost).trim()==='')throw new Error(t('请填写已核对金额。'));await api('/api/settings/usage/reconcile',{method:'POST',body:{connection:draft.id,id:correction.id,cost:Number(correction.cost),quantities:JSON.parse(correction.quantities || '{}'),confirmed:correction.confirmed===true}});state.usage=await api('/api/settings/usage?id='+encodeURIComponent(draft.id));state.draft.usageCorrection=null;(state.extras[draft.id] ||= {}).usageCorrection=null;state.message=t('核对结果已保存。');
      } else if (action.startsWith('llm-billing-')) { const result=await api('/api/settings/billing',{method:'POST',body:{id:draft.id,operation:action.slice('llm-billing-'.length),parameters:JSON.parse(draft.billingParameters || '{}'),confirm:draft.billingConfirm?'apply-provider-limit':null}}); state.draft.billingSnapshot=result;state.draft.billingConfirm=false;(state.extras[draft.id] ||= {}).billingConfirm=false;state.message=t('已读取供应商记录；与本机估价分开显示。');
      } else if (action === 'llm-usage') { state.usage = await api('/api/settings/usage?id='+encodeURIComponent(draft.id)); state.message='';
      } else if (action === 'llm-activate') {
        await api('/api/settings/llm/activate', { method: 'POST', body: { id: draft.id } }); state.message = t('已设为默认回答模型。Melo 的 Agent 指令与工具配置保留。');
      } else if (action === 'llm-test' || action === 'llm-vision' || action === 'llm-search' || action === 'llm-models') {
        state.message = action !== 'llm-models' ? t('正在发送真实模型请求…') : t('正在读取模型列表…'); render();
        const result = await api(`/api/settings/llm/${action === 'llm-models' ? 'models' : 'test'}`, { method: 'POST', body: { id: draft.id, modality: action === 'llm-search' ? 'search' : action === 'llm-vision' ? 'vision' : 'text' } });
        state.message = action === 'llm-models' ? t('已读取 {count} 个模型；选择或手填模型 ID 后可测试。', { count: result.models.length }) : result.ok ? t('请求成功 · {ms} ms · 请求模型：{requested} · 返回模型：{reported} · 回答：{preview}', { ms: result.latencyMs, requested: result.requestedModel, reported: result.reportedModel || t('服务未提供'), preview: result.preview }) : t('请求失败：{error} · {guidance}', { error: result.error, guidance: t(result.guidance || "") });
      } else if (action === 'llm-oauth') {
        if (draft.providerId === 'chatgpt') await chatgptLogin();
        else {
          const flow = await api('/api/settings/llm/oauth', { method: 'POST', body: { id: draft.id } });
          state.oauth = flow; openUrl(flow.url); state.message = t('请在浏览器完成授权。');
          const poll = async () => {
            if (state.oauth?.id !== flow.id) return;
            try {
              const status = await api('/api/settings/llm/oauth/status', { method: 'POST', body: { id: flow.id } });
              if (['pending', 'exchanging'].includes(status.status)) { setTimeout(poll, 2000); return; }
              state.oauth = null; state.message = status.status === 'completed' ? t('授权已保存。选择模型后点击“测试实际请求”。') : status.error || (status.status === 'cancelled' ? t('授权已取消，请重试。') : t('授权已过期或失败，请重试。'));
              state.draft = null; await refresh(); render();
            } catch { state.oauth = null; state.message = t('无法读取授权状态，请刷新后重试。'); render(); }
          };
          setTimeout(poll, 2000);
        }
      } else state.message = t('连接已保存；设为当前模型后用于新的请求。');
    }
    await refresh();
  } catch (error) { if(action==='llm-save'&&editSession.status!=='saved'){editSession.failed(error);state.conflict=error.code==='LLM_PROFILE_CONFLICT'||/连接已发生变化/.test(error.message);} state.message = error.message || t('连接操作失败'); }
  finally { state.busy = false; render(); }
  return true;
}
