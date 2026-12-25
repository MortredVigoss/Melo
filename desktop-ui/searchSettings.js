import { escapeHtml } from './i18n.js';
import { t, ui } from './i18n.js';
import { EditSession, renderEditActions, paintEditActions } from './settingsEdit.js';
import { nameAndNote, settingRow } from './settingRow.js';

// Same read-only → Edit → Save / Cancel toolbar as the other settings blocks
// (audit 2026-10-22; this block used to carry its own three buttons).
const session = new EditSession();
const state = { busy: false, draft: null, message: '' };
const draftFrom = config => ({ ...(config.agentRuntime?.search || {}), apiKey: '', clearKey: false, proxyRanges: (config.proxyAddressRanges || []).join(', ') });

export function renderSearchSettings(config) {
  if (!session.editing && session.status !== 'saving') state.draft = draftFrom(config);
  const draft = state.draft || {}, disabled = !session.editing || state.busy ? 'disabled' : '';
  const row = (name, text, notes, control) => { const words = nameAndNote(text); return settingRow({ id: 'search-' + name, label: words.label, notes: [...words.notes, ...notes], control }); };
  const toggle = (name, text, on, ...notes) => row(name, text, notes, names => `<input type="checkbox" name="${name}" ${names} ${on ? 'checked' : ''}>`);
  return ui`<section class="surface-card settings-card search-settings" data-search-settings>
    <h2 class="pane-title">联网搜索</h2><p class="page-kicker">公开信息优先通过已验证的 Hosted Search 或配置的 Search API 检索；两者都没有时使用内置网页检索（无需密钥，可在下方关闭）。</p>
    ${renderEditActions(session, { prefix: 'search-settings', disabled: state.busy })}
    <fieldset class="settings-connection-fields" ${disabled}>
      ${toggle('enabled', t('启用 HTTP Search'), draft.backend === 'http')}
      ${row('provider', t('搜索服务'), [], names => ui`<select class="config-select" name="provider" ${names}><option value="custom" ${draft.provider !== 'brave' ? 'selected' : ''}>兼容 HTTP</option><option value="brave" ${draft.provider === 'brave' ? 'selected' : ''}>Brave Search API</option></select>`)}
      ${row('endpoint', t('Search 地址（Brave 留空使用默认地址）'), [], names => `<input class="config-input" name="endpoint" ${names} value="${escapeHtml(draft.endpoint)}">`)}
      ${toggle('usesKey', t('使用本机 Search 凭证'), draft.credentialRef || draft.provider === 'brave', t('Search 凭证仅保存于本机，并绑定该地址。保存配置不会发送搜索请求，也不代表服务已验证。'))}
      ${row('apiKey', t('新的 Search API Key'), [], names => ui`<input class="config-input" name="apiKey" type="password" autocomplete="off" ${names} value="${escapeHtml(draft.apiKey)}" placeholder="留空保留这个地址原有的密钥">`)}
      ${toggle('clearKey', t('清除此地址已保存的 Search Key'), draft.clearKey)}
      ${toggle('browserFallback', t('允许内置网页检索（无需密钥，默认开启）'), draft.browserFallback)}
      ${row('maxResults', t('搜索条数上限'), [], names => `<input class="config-input" type="number" name="maxResults" min="1" max="8" ${names} value="${escapeHtml(draft.maxResults || 8)}">`)}
      ${row('timeoutMs', t('搜索超时（毫秒）'), [], names => `<input class="config-input" type="number" name="timeoutMs" min="3000" max="120000" ${names} value="${escapeHtml(draft.timeoutMs || 20000)}">`)}
      ${row('proxyRanges', t('代理软件的假地址段（多个用逗号隔开）'), [t('网页访问本机或局域网前会先问你。如果打开普通网站也被询问，把代理软件分配的假地址段填在这一项里。')], names => `<input class="config-input" name="proxyRanges" spellcheck="false" autocomplete="off" ${names} value="${escapeHtml(draft.proxyRanges)}">`)}
    </fieldset>
    <p role="status" aria-live="polite">${escapeHtml(state.message)}</p>
  </section>`;
}

export function editSearchSettings(target) {
  const root = target.closest?.('[data-search-settings]');
  if (!root) return false;
  if (!session.editing || !target.name || state.busy) return true;
  const value = target.type === 'checkbox' ? target.checked : target.value;
  if (target.name === 'enabled') state.draft.backend = value ? 'http' : 'none';
  else if (target.name === 'usesKey') state.draft.credentialRef = value ? 'search' : '';
  else { state.draft[target.name] = value; if (target.name === 'provider') state.draft.endpoint = ''; }
  session.change(); state.message = '';
  paintEditActions(root.querySelector?.('.settings-edit-toolbar'), session, { prefix: 'search-settings', disabled: state.busy });
  return true;
}

export async function handleSearchSettings(action, { api, render, refresh }) {
  if (!action?.startsWith('search-settings-')) return false;
  if (state.busy) return true;
  if (action === 'search-settings-edit') { session.begin(); state.message = ''; render(); return true; }
  if (action === 'search-settings-cancel') { session.cancel(); state.draft = null; state.message = t('已取消修改'); render(); return true; }
  if (action !== 'search-settings-save' || !session.start()) return true;
  const draft = { ...state.draft };
  state.busy = true; render();
  try {
    await api('/api/settings/model', { method: 'POST', body: { agentRuntime: { version: 1, search: {
      backend: draft.backend || 'none', provider: draft.provider || 'custom', endpoint: draft.endpoint || '',
      credentialRef: draft.credentialRef || '', browserFallback: draft.browserFallback === true,
      // Only what the user set. The two inputs show a default while nothing is saved; writing that
      // default back changed how searches run for anyone who saved this page for another reason
      // (the result count a search asks for by default, and the built-in search's time limit).
      ...(draft.maxResults ? { maxResults: Number(draft.maxResults) } : {}), ...(draft.timeoutMs ? { timeoutMs: Number(draft.timeoutMs) } : {}),
    } }, searchApiKey: draft.apiKey, clearSearchKey: draft.clearKey === true,
      proxyAddressRanges: String(draft.proxyRanges || '').split(/[\s,，;；]+/u).filter(Boolean) } });
    session.saved(); state.message = t('Search 配置已保存，尚未验证真实服务。');
    state.draft.apiKey = ''; await refresh();
  } catch (error) { session.failed(error); state.message = error.message || t('保存失败，输入已保留'); }
  finally { state.busy = false; render(); }
  return true;
}
