import { AGENT_LOOP_CONTRACT } from '../../../shared/agent/loopContract.js';
// Customize page — handlers, loaders and the actions / forms registered with app.js
// (architecture B3 step 1, 2026-10-20). Byte-for-byte move out of
// desktop-ui/app.js: function bodies and their comments are unchanged; case
// bodies of app.js's click / submit dispatchers became the action and form
// handlers below (one indentation level less, top-level `break;` → `return;`,
// equivalent because nothing followed the switch inside its try block).
// app.js names they read come from ./context.js (transitional, live bindings).
import { pickConnectorField } from '../../connectorDraft.js';
import { allChatAgentProfiles, api, applyBootstrap, applyBootstrapPreservingDrafts, bgRender, getBootstrap, minimaxTtsConfigPatchForVoice, modelSetupDraft, openExternalUrl, patchSettings, refreshBootstrap, render, resolveActiveMinimaxVoiceId, setError, setTtsVoice, notify, ttsVoice } from './context.js';
import { t } from '../../i18n.js';
import { customizeState } from './state.js';
import { chosenAgents, mcpProblemNotice } from './mcpServerSettings.js';

// Parse the comma-separated skill form fields (folders, allowedAgentIds,
// toolWhitelist). Pulled out so create + update share the same
// interpretation and tests can pin the behavior in one place.
function parseSkillCsvList(raw) {
  return String(raw || '').split(',').map(v => v.trim()).filter(Boolean);
}

function normalizeSkillFormBody(formData) {
  const folders = parseSkillCsvList(formData.get('folders'));
  const allowedAgentRaw = parseSkillCsvList(formData.get('allowedAgentIds'));
  const toolWhitelistRaw = parseSkillCsvList(formData.get('toolWhitelist'));
  const rawType = String(formData.get('type') || '').trim().toLowerCase();
  const type = rawType === 'prompt' ? 'prompt' : 'executable';
  const iterN = Number(formData.get('maxIterations'));
  const maxIterations = Number.isFinite(iterN) && iterN >= 1 && iterN <= AGENT_LOOP_CONTRACT.skillLimits.maxIterations ? Math.floor(iterN) : AGENT_LOOP_CONTRACT.skillLimits.iterations;
  return {
    name: String(formData.get('name') || '').trim(),
    description: String(formData.get('description') || '').trim(),
    addedBy: String(formData.get('addedBy') || '').trim(),
    invokedBy: String(formData.get('invokedBy') || '').trim(),
    systemPrompt: String(formData.get('systemPrompt') || '').trim(),
    folders,
    type,
    maxIterations,
    // null means "any agent" — respect the UI's "All agents" chip state by
    // emitting null rather than an empty array (empty array would be
    // interpreted as "no agents can see this skill").
    allowedAgentIds: allowedAgentRaw.length > 0 ? allowedAgentRaw : null,
    toolWhitelist: toolWhitelistRaw.length > 0 ? toolWhitelistRaw : null,
  };
}

async function handleCreateCustomSkill(form) {
  const formData = new FormData(form);
  const patch = normalizeSkillFormBody(formData);
  const payload = await api('/api/skills/custom', {
    method: 'POST',
    body: {
      skill: {
        id: String(formData.get('id') || '').trim(),
        ...patch,
      },
    },
  });
  form.reset();
  applyBootstrap(payload);
}

async function handleUpdateCustomSkill(form) {
  const formData = new FormData(form);
  const payload = await api('/api/skills/custom/update', {
    method: 'POST',
    body: {
      skillId: form.dataset.skillId,
      patch: normalizeSkillFormBody(formData),
    },
  });
  applyBootstrap(payload);
}

// Expose for unit tests (Node doesn't export window, so we attach through
// globalThis for a non-invasive testing hook).
if (typeof globalThis !== 'undefined') {
  globalThis.__meloUiInternals__ = Object.assign(globalThis.__meloUiInternals__ || {}, {
    parseSkillCsvList,
    normalizeSkillFormBody,
  });
}

async function handleRemoveCustomSkill(skillId) {
  const payload = await api('/api/skills/custom/remove', {
    method: 'POST',
    body: { skillId },
  });
  applyBootstrap(payload);
}

async function handlePingExternalConnector(connectorId) {
  const payload = await api('/api/connectors/external/ping', {
    method: 'POST',
    body: { connectorId },
  });
  applyBootstrap(payload);
}

/**
 * Phase 3.3.4 — Skill health panel. Summarises per-skill run counts,
 * success rate, P50 duration, and the most recent errors. Fetched
 * lazily on first render; a refresh button re-queries.
 */
async function refreshSkillRunStats() {
  if (customizeState.skillRunStats.loading) return;
  customizeState.skillRunStats.loading = true;
  customizeState.skillRunStats.error = null;
  bgRender();
  try {
    const response = await api('/api/skills/runs/stats');
    customizeState.skillRunStats.skills = Array.isArray(response?.skills) ? response.skills : [];
    customizeState.skillRunStats.loaded = true;
  } catch (err) {
    customizeState.skillRunStats.error = err?.message || t('无法读取技能运行记录');
  } finally {
    customizeState.skillRunStats.loading = false;
    bgRender();
  }
}

// While the list of services is on screen its states follow the server: a connection can drop and come back at
// any time. The cached page would otherwise go on showing what was true when it was first opened.
let mcpWatch = null;
function watchMcpStates() {
  if (mcpWatch) return;
  const look = async () => {
    const shown = globalThis.document?.querySelector('[data-mcp-status]');
    if (!shown) { clearInterval(mcpWatch); mcpWatch = null; return; }
    if (customizeState.advanced.loading || look.busy) return;
    look.busy = true;
    try { await refreshMcpStates(); } finally { look.busy = false; }
  };
  mcpWatch = setInterval(look, 3000);
  mcpWatch.unref?.();
  setTimeout(look, 0); // after this render is in the page
}

async function refreshMcpStates() {
  const state = customizeState.advanced, marker = state.mcpRead = Symbol();
  try {
    const resp = await api('/api/mcp/servers');
    if (state !== customizeState.advanced || state.mcpRead !== marker) return;
    const next = { cliServers: Array.isArray(resp?.servers) ? resp.servers : [], mcpStates: resp?.states || {} };
    const now = customizeState.advanced;
    if (JSON.stringify(next) !== JSON.stringify({ cliServers: now.cliServers, mcpStates: now.mcpStates || {} })) {
      Object.assign(now, next);
      bgRender();
    }
    return next;
  } catch { /* the page keeps what it last knew; its own refresh reports errors */ }
}

async function handleReloadMcpServers() {
  try {
    const resp = await api('/api/mcp/reload', { method: 'POST' });
    customizeState.advanced.cliServers = Array.isArray(resp?.servers) ? resp.servers : [];
    customizeState.advanced.mcpStates=resp?.states || {};
    notify({level:'success',text:t('已重新连接 {count} 个 MCP 服务。', { count: customizeState.advanced.cliServers.length })});
    render();
  } catch (err) {
    notify({level:'error',text:t('重新连接 MCP 服务失败：{error}', { error: err?.message || err })});
  }
}

async function handleDisconnectMcpServer(name) {
  if (!name) return;
  try {
    await api('/api/mcp/disconnect', { method: 'POST', body: { name } });
    // Refresh the list so the UI reflects the new state.
    await refreshAdvancedStatus();
  } catch (err) {
    notify({level:'error',text:t('断开连接失败：{error}', { error: err?.message || err })});
  }
}

async function refreshSafetyAllowlist() {
  if (customizeState.safetyAllowlist.loading) return;
  customizeState.safetyAllowlist.loading = true;
  customizeState.safetyAllowlist.error = null;
  bgRender();
  try {
    const [response, tools, audit] = await Promise.all([api('/api/safety/file-allowlist'), api('/api/tools/permission-rules'), api('/api/permissions/audit')]);
    customizeState.safetyAllowlist.audit = audit.events || [];
    customizeState.safetyAllowlist.rules = [...(response.rules || []), ...(tools.rules || []).map(r => ({ ...r, id: `tool:${r.id || r.toolId}`, toolId: r.toolId, operation: r.action, scope: 'tool', realPath: r.toolId })), ...(audit.commands || []).map(r=>({...r,id:`command:${r.id}`,commandRuleId:r.id,operation:'bash',scope:'command',realPath:`${r.template.command} · ${r.template.cwd}`}))];
    customizeState.safetyAllowlist.loaded = true;
  } catch (err) {
    customizeState.safetyAllowlist.error = err?.message || t('无法读取授权规则');
  } finally {
    customizeState.safetyAllowlist.loading = false;
    bgRender();
  }
}

async function removeSafetyAllowlistRule(id) {
  if (!id || customizeState.safetyAllowlist.pendingRemoveId === id) return;
  customizeState.safetyAllowlist.pendingRemoveId = id;
  bgRender();
  try {
    const selectedRule = customizeState.safetyAllowlist.rules.find(r => r.id === id);
    if (selectedRule?.commandRuleId) { await api('/api/permissions/command/remove',{method:'POST',body:{id:selectedRule.commandRuleId}}); await refreshSafetyAllowlist(); return; }
    const toolId = selectedRule?.toolId;
    await api(toolId ? '/api/tools/permission-rules/remove' : '/api/safety/file-allowlist/remove', {
      method: 'POST', body: toolId ? { toolId, id:selectedRule.id.startsWith('tool:') && selectedRule.permissionScope ? selectedRule.id.slice(5) : undefined } : { id },
    });
    await refreshSafetyAllowlist();
  } catch (err) {
    customizeState.safetyAllowlist.error = err?.message || t('撤销失败');
  } finally {
    customizeState.safetyAllowlist.pendingRemoveId = null;
    render();
  }
}

async function refreshDomainCookies() {
  if (customizeState.domainCookies.loading) return;
  customizeState.domainCookies.loading = true;
  customizeState.domainCookies.error = null;
  bgRender();
  try {
    const response = await api('/api/settings/domain-cookies');
    customizeState.domainCookies.hosts = Array.isArray(response.hosts) ? response.hosts : [];
    customizeState.domainCookies.loaded = true;
  } catch (err) {
    customizeState.domainCookies.error = err?.message || t('无法读取 Cookie');
  } finally {
    customizeState.domainCookies.loading = false;
    bgRender();
  }
}

async function upsertDomainCookie() {
  if (customizeState.domainCookies.addInFlight) return;
  const host = String(customizeState.domainCookies.addHost || '').trim();
  const cookieString = String(customizeState.domainCookies.addCookie || '').trim();
  if (!host) {
    customizeState.domainCookies.addError = t('请填写主机名。');
    bgRender();
    return;
  }
  if (!cookieString) {
    customizeState.domainCookies.addError = t('请填写 Cookie。');
    bgRender();
    return;
  }
  customizeState.domainCookies.addInFlight = true;
  customizeState.domainCookies.addError = '';
  render();
  try {
    await api('/api/settings/domain-cookies/upsert', {
      method: 'POST',
      body: { host, cookieString },
    });
    customizeState.domainCookies.addHost = '';
    customizeState.domainCookies.addCookie = '';
    customizeState.domainCookies.loaded = false;
    await refreshDomainCookies();
  } catch (err) {
    customizeState.domainCookies.addError = err?.message || t('无法保存 Cookie');
  } finally {
    customizeState.domainCookies.addInFlight = false;
    render();
  }
}

async function removeDomainCookie(host) {
  if (!host || customizeState.domainCookies.pendingRemoveHost === host) return;
  customizeState.domainCookies.pendingRemoveHost = host;
  render();
  try {
    await api('/api/settings/domain-cookies/remove', {
      method: 'POST',
      body: { host },
    });
    customizeState.domainCookies.loaded = false;
    await refreshDomainCookies();
  } catch (err) {
    customizeState.domainCookies.error = err?.message || t('无法移除 Cookie');
  } finally {
    customizeState.domainCookies.pendingRemoveHost = null;
    render();
  }
}

async function refreshSkillMarkdown(skillId) {
  const current = customizeState.skillMarkdown[skillId] || {};
  if (current.loading) return;
  customizeState.skillMarkdown[skillId] = { ...current, loading: true, error: null };
  bgRender();
  try {
    const response = await api(`/api/skills/export?id=${encodeURIComponent(skillId)}`);
    customizeState.skillMarkdown[skillId] = {
      loading: false,
      markdown: response?.markdown || '',
      error: null,
      copyToast: null,
    };
  } catch (err) {
    customizeState.skillMarkdown[skillId] = {
      loading: false,
      markdown: '',
      error: err?.message || t('无法读取 SKILL.md'),
    };
  } finally {
    bgRender();
  }
}

// Moved from app.js (B3 step 2): the Tools & Tasks status cache is feature state.
async function refreshAdvancedStatus() {
  if (customizeState.advanced.loading) return;
  customizeState.advanced.loading = true;
  const marker = customizeState.advanced.mcpRead = Symbol();
  customizeState.advanced.error = null;
  bgRender();
  try {
    // Fan out — independent endpoints, none of which block the
    // others, so a slow one doesn't gate the rest.
    const [serversResp, diagnosticsResp, retainedResp] = await Promise.all([
      api('/api/mcp/servers').catch(err => ({ _error: err?.message || 'mcp/servers failed' })),
      api('/api/diagnostics?storage=1').catch(err => ({ _error: err?.message || 'diagnostics failed' })),
      api('/api/workspace/retained').catch(err=>({_error:err.message})),
    ]);
    const errors = [serversResp, diagnosticsResp, retainedResp]
      .filter(r => r && r._error)
      .map(r => r._error);
    if (errors.length === 3) {
      customizeState.advanced.error = errors.join(' · ');
    } else {
      if (customizeState.advanced.mcpRead === marker && !serversResp?._error) {
        customizeState.advanced.cliServers = Array.isArray(serversResp?.servers) ? serversResp.servers : [];
        customizeState.advanced.mcpStates = serversResp?.states || {};
      }
      customizeState.advanced.diagnostics = diagnosticsResp?._error ? null : diagnosticsResp;
      customizeState.advanced.retainedFiles = retainedResp?._error ? null : retainedResp;
      customizeState.advanced.loaded = true;
      // Surface partial errors without blanking the panel.
      if (errors.length > 0) {
        customizeState.advanced.error = t('有一部分没有读到：{error}', { error: errors.join(' · ') });
      }
    }
  } catch (err) {
    customizeState.advanced.error = err?.message || t('无法读取状态');
  } finally {
    customizeState.advanced.loading = false;
    render();
  }
}

// app.js's 'input' listener branches for this page, at their old positions:
// the skills search box, then the domain-cookie host / cookie inputs.
// Returns true when it handled the event.
export function handleInput(target) {
  if (target.name === 'clientId' && target.closest('[data-mcp-app]')) {
    const secret = target.closest('[data-mcp-app]').querySelector('[name=clientSecret]');
    if (secret) {
      secret.value = '';
      secret.placeholder = target.value.trim() === target.defaultValue.trim() && secret.dataset.saved === 'yes' ? t('已保存') : '';
    }
    return true;
  }
  if (target.dataset?.action === 'set-skill-filter-query') {
    customizeState.skillFilter.query = target.value;
    render();
    return true;
  }
  // Phase 4 — domain cookie form. Sync to state so render() doesn't
  // wipe user input mid-typing. No render() call here: the typing
  // guard above defers re-renders, and the form value already lives
  // in DOM, so the next render-from-elsewhere will reflect the same
  // value through `${escapeHtml(addHost/addCookie)}`.
  if (target.dataset.domainCookieHost !== undefined) {
    customizeState.domainCookies.addHost = target.value;
    return true;
  }
  if (target.dataset.domainCookieString !== undefined) {
    customizeState.domainCookies.addCookie = target.value;
    return true;
  }
  return false;
}

// app.js's 'change' listener branches, at their old positions: the safety
// allowlist filter selects (before the image / LLM-connection editors) and,
// inside the try block, the skill state filter select.
export function handleChange(target) {
  if (target.dataset.permissionFilter) { customizeState.safetyAllowlist.filters ||= {}; customizeState.safetyAllowlist.filters[target.dataset.permissionFilter] = target.value; render(); return true; }
  return false;
}
export function handleSkillFilterStateChange(target) {
  // Phase 3.3.2 — skill state filter select.
  if (target.dataset.action === 'set-skill-filter-state') {
    const allowed = new Set(['all', 'enabled', 'disabled', 'builtin', 'custom', 'disk']);
    customizeState.skillFilter.state = allowed.has(target.value) ? target.value : 'all';
    render();
    return true;
  }
  return false;
}

export const customizeActions = {
  'open-customize-section': async ({ action, trigger, event }) => {
      await patchSettings({
        activeView: 'customize',
        selectedCustomizeSection: trigger.dataset.section,
      });
      return;
  },
  'refresh-safety-allowlist': async ({ action, trigger, event }) => {
      customizeState.safetyAllowlist.loaded = false;
      await refreshSafetyAllowlist();
      return;
  },
  'safety-allowlist-remove': async ({ action, trigger, event }) => {
      await removeSafetyAllowlistRule(trigger.dataset.ruleId);
      return;
  },
  'refresh-domain-cookies': async ({ action, trigger, event }) => {
      customizeState.domainCookies.loaded = false;
      await refreshDomainCookies();
      return;
  },
  'domain-cookie-save': async ({ action, trigger, event }) => {
      // Pull the current input values into state right before save —
      // input listeners only sync on the next keystroke, so reading
      // the DOM directly here ensures we don't miss the last char.
      const hostInput = document.querySelector('[data-domain-cookie-host]');
      const cookieInput = document.querySelector('[data-domain-cookie-string]');
      if (hostInput) customizeState.domainCookies.addHost = hostInput.value || '';
      if (cookieInput) customizeState.domainCookies.addCookie = cookieInput.value || '';
      await upsertDomainCookie();
      return;
  },
  'domain-cookie-remove': async ({ action, trigger, event }) => {
      await removeDomainCookie(trigger.dataset.host);
      return;
  },
  'skill-detail-tab': async ({ action, trigger, event }) => {
      customizeState.skillDetailTab = trigger.dataset.tab || 'overview';
      render();
      if (customizeState.skillDetailTab === 'markdown') {
        const id = trigger.dataset.skillId;
        if (id && !customizeState.skillMarkdown[id]?.markdown) {
          refreshSkillMarkdown(id);
        }
      }
      return;
  },
  'copy-skill-markdown': async ({ action, trigger, event }) => {
      const id = trigger.dataset.skillId;
      const cached = id ? customizeState.skillMarkdown[id]?.markdown : null;
      if (cached && navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(cached);
          customizeState.skillMarkdown[id] = { ...customizeState.skillMarkdown[id], copyToast: t('已复制') };
          render();
          setTimeout(() => {
            if (customizeState.skillMarkdown[id]) {
              customizeState.skillMarkdown[id] = { ...customizeState.skillMarkdown[id], copyToast: null };
              bgRender();
            }
          }, 1500);
        } catch (err) {
          customizeState.skillMarkdown[id] = { ...customizeState.skillMarkdown[id], copyToast: t('复制失败') };
          render();
        }
      }
      return;
  },
  'toggle-mcp-preset': async ({ action, trigger, event }) => {
      // Advanced page MCP toggle — flip the corresponding `enable*Mcp`
      // config flag and re-bootstrap the MCP servers so the change
      // takes effect immediately.  Server-side validates that the flag
      // is one of the whitelisted built-ins.
      const flag = trigger.dataset.presetFlag;
      const nextEnabled = trigger.dataset.nextEnabled === '1';
      if (!flag) return;
      try {
        await api('/api/mcp/preset-toggle', {
          method: 'POST',
          body: { flag, enabled: nextEnabled },
        });
        // Refresh the bootstrap so mcpPresets[].enabled reflects the new
        // flag values; also clear the Advanced cache so the connected-
        // tools count updates on the next render.
        customizeState.advanced = { ...customizeState.advanced, loaded: false };
        await refreshBootstrap();
        await refreshAdvancedStatus();
      } catch (err) {
        setError(t('切换失败：{error}', { error: err?.message || err }));
        render();
        setTimeout(() => { setError(null); render(); }, 4000);
      }
      return;
  },
  'select-customize-item': async ({ action, trigger, event }) => {
      if (trigger.dataset.section === 'skills') {
        await patchSettings({
          activeView: 'customize',
          selectedCustomizeSection: 'skills',
          selectedSkillId: trigger.dataset.id,
        });
      } else if (trigger.dataset.section === 'agents') {
        await patchSettings({
          activeView: 'customize',
          selectedCustomizeSection: 'agents',
          selectedAgentId: trigger.dataset.id,
        });
      } else {
        await patchSettings({
          activeView: 'customize',
          selectedCustomizeSection: 'connectors',
          selectedConnectorId: trigger.dataset.id,
        });
      }
      return;
  },
  'toggle-skill': async ({ action, trigger, event }) => {
      applyBootstrapPreservingDrafts(
        await api('/api/customize/skill-toggle', {
          method: 'POST',
          body: { skillId: trigger.dataset.skillId },
        }),
      );
      return;
  },
  'set-skill-filter-tag': async ({ action, trigger, event }) => {
      // Phase 3.3.2 — empty string ("All tags" chip) clears the tag filter.
      const nextTag = trigger.dataset.tag || '';
      customizeState.skillFilter.tag = nextTag ? nextTag : null;
      render();
      return;
  },
  'reset-skill-filter': async ({ action, trigger, event }) => {
      customizeState.skillFilter = { query: '', tag: null, state: 'all' };
      render();
      return;
  },
  'refresh-skill-runs': async ({ action, trigger, event }) => {
      refreshSkillRunStats();
      return;
  },
  'dismiss-skill-proposal': async ({ action, trigger, event }) => {
      await api('/api/skill-proposals/dismiss', {
        method: 'POST',
        body: { seedId: trigger.dataset.seedId },
      });
      // Drop the proposal from the in-memory bootstrap immediately so the
      // user sees it vanish without waiting for a full refresh.
      if (getBootstrap()?.customize?.skillProposals) {
        getBootstrap().customize.skillProposals =
          getBootstrap().customize.skillProposals.filter(
            p => p.seedId !== trigger.dataset.seedId,
          );
        render();
      }
      return;
  },
  'promote-skill-proposal': async ({ action, trigger, event }) => {
      // Jump the user to the custom-skill create card with the
      // proposal's summary pre-filled. The actual LLM-backed drafting
      // still goes through /save-as-skill on the CLI or Telegram side —
      // the UI path is a "seed the form" shortcut so the user finishes
      // the wording themselves.
      const seedId = trigger.dataset.seedId;
      const proposal = (getBootstrap()?.customize?.skillProposals || []).find(
        p => p.seedId === seedId,
      );
      await patchSettings({
        activeView: 'customize',
        selectedCustomizeSection: 'skills',
      });
      if (proposal) {
        // Drop the proposal once the user engages with it so the panel
        // doesn't keep re-offering it on every render.
        await api('/api/skill-proposals/dismiss', {
          method: 'POST',
          body: { seedId },
        });
        getBootstrap().customize.skillProposals =
          getBootstrap().customize.skillProposals.filter(p => p.seedId !== seedId);
        // Populate the create-skill form with a starting point.
        setTimeout(() => {
          const form = document.querySelector('[data-form="skill-custom-create"]');
          if (!form) return;
          form.elements.description && (form.elements.description.value = proposal.summary || '');
          form.elements.systemPrompt
            && (form.elements.systemPrompt.value =
              t('这个流程最近重复出现了 {count} 次。', { count: proposal.occurrences || 1 }));
          form.elements.id?.focus();
        }, 0);
      }
      return;
  },
  'toggle-connector': async ({ action, trigger, event }) => {
      applyBootstrapPreservingDrafts(
        await api('/api/customize/connector-toggle', {
          method: 'POST',
          body: { connectorId: trigger.dataset.connectorId },
        }),
      );
      return;
  },
  'ping-connector': async ({ action, trigger, event }) => {
      await handlePingExternalConnector(trigger.dataset.connectorId);
      return;
  },
  'manage-add-http-mcp': async ({trigger})=>{
    const panel=trigger.closest('[data-mcp-setup]');
    const val=k=>panel.querySelector('[name="'+k+'"]').value.trim();
    const result=await api('/api/mcp/http-server',{method:'POST',body:{name:val('name'),url:val('url'),bearer:val('bearer'),agentIds:chosenAgents(panel)}});
    panel.querySelector('[name="bearer"]').value='';
    await refreshBootstrap();
    customizeState.advanced.loaded=false; render();
    notify({level:result.connected?'success':'warning',text:result.connected?t('已连接'):result.signInNeeded?t('需要登录'):mcpProblemNotice(result.problem)});
  },
  'manage-save-mcp-settings': async ({trigger}) => {
    const panel = trigger.closest('[data-mcp-settings]'), time = panel.querySelector('[name=timeoutSeconds]');
    trigger.disabled = true;
    try {
      await api('/api/mcp/server-settings', { method: 'POST', body: { name: trigger.dataset.serverName, agentIds: chosenAgents(panel), ...(time ? { timeoutSeconds: Number(time.value) } : {}) } });
      await refreshBootstrap();
      notify({ level: 'success', text: t('已保存') });
    } catch (err) { notify({ level: 'error', text: err?.message || String(err) }); }
    finally { trigger.disabled = false; }
    render();
  },
  'manage-mcp-sign-in': async ({trigger}) => {
    const { serverName: name, signInAction: action } = trigger.dataset, adv = customizeState.advanced, pages = adv.signInPages ||= {};
    const busy = adv.signInBusy ||= new Set();
    if (busy.has(name)) return;
    busy.add(name);
    const field = key => trigger.closest('[data-mcp-app]')?.querySelector(`[name="${key}"]`);
    const registration = action === 'app' ? {clientId:field('clientId')?.value.trim(), clientSecret:field('clientSecret')?.value.trim(), scope:field('scope')?.value.trim()} : null;
    trigger.disabled = true;
    adv.mcpRead = null; // A poll issued before this decision cannot override its result.
    delete pages[name];
    try {
      const result = await api('/api/mcp/sign-in', { method:'POST', body:{name,action,...registration} });
      if (!result?.ok) throw new Error();
      // The link stays on the page in case the browser did not open.
      if (result.url) { pages[name] = result.url; openExternalUrl(result.url); }
      if (registration) {
        const secret = field('clientSecret');
        if (secret && secret.value.trim() === registration.clientSecret && field('clientId')?.value.trim() === registration.clientId) secret.value = '';
        notify({level:'success',text:t('已保存')});
      }
      const next = await refreshMcpStates();
      const status = next?.mcpStates?.[name]?.signIn;
      if (result.revocation === 'unconfirmed' || status?.revocation === 'unconfirmed') {
        notify({level:'warning',text:t('已在本机退出登录，服务端是否撤销授权尚未确认。请在该服务中检查。')});
      } else if (!next) notify({level:'warning',text:t('无法读取状态')});
    } catch {
      // Do not echo service errors into a notification: they may include credentials.
      notify({level:'error',text:registration ? t('保存失败，输入已保留') : t('登录状态变更未确认，请刷新后重试。')});
      await refreshMcpStates();
    } finally {
      trigger.disabled = false;
      busy.delete(name);
    }
  },
  'manage-platform-login': async ({trigger})=>{
    const name=trigger.dataset.serverName;
    trigger.disabled=true;
    try {
      const result=await api('/api/mcp/platform-login',{method:'POST',body:{name:trigger.dataset.serverName,action:trigger.dataset.loginAction}});
      const states=customizeState.advanced.platformLogin ||= {};
      const old=states[name];
      states[name]={status:result.status,time:Date.now(),image:result.image || (result.status==='login_required' && old?.time>Date.now()-120000?old.image:null)};
      render();
    } finally {trigger.disabled=false;}
  },
  'reload-mcp-servers': async ({ action, trigger, event }) => {
      await handleReloadMcpServers();
      return;
  },
  'disconnect-mcp-server': async ({ action, trigger, event }) => {
      await handleDisconnectMcpServer(trigger.dataset.serverName);
      return;
  },
  'remove-custom-skill': async ({ action, trigger, event }) => {
      await handleRemoveCustomSkill(trigger.dataset.skillId);
      return;
  },
  'test-minimax-tts': async ({ action, trigger, event }) => {
      // Send whatever the user has typed; the server falls back to the
      // saved config for any blank field (so the masked password input
      // doesn't force users to retype an already-saved key). Status
      // renders inline next to the button. Mirror handleSaveConnectorConfig:
      // the password input always renders empty, so prefer the shared
      // draft (kept up to date by the form input handler) before
      // falling back to FormData.
      const form = trigger.closest('form#connector-config-form');
      const status = form?.querySelector('[data-tts-test-status]');
      const fd = form ? new FormData(form) : null;
      const draft = modelSetupDraft() || {};
      const apiKey  = pickConnectorField(draft, fd, 'minimaxApiKey');
      const groupId = pickConnectorField(draft, fd, 'minimaxGroupId');
      const voiceId = pickConnectorField(draft, fd, 'minimaxVoiceId');
      // Pre-flight: at least one path (form or saved) must yield a key
      // and a voice id. The server re-checks both via getResolvedConfig
      // so the UI message stays advisory.
      const savedKey   = Boolean(getBootstrap()?.settings?.config?.hasMinimaxKey);
      const savedVoice = Boolean(getBootstrap()?.settings?.config?.minimaxVoiceId);
      if (!apiKey && !savedKey) {
        if (status) status.textContent = t('请先填写或保存 MiniMax API 密钥');
        return;
      }
      if (!voiceId && !savedVoice) {
        if (status) status.textContent = t('请填写音色 ID');
        return;
      }
      if (status) status.textContent = t('正在合成…');
      try {
        const result = await api('/api/tts/test-minimax', {
          method: 'POST',
          body: {
            apiKey,
            groupId,
            voiceId,
            text: t('你好，这是 MiniMax 测试朗读。Hello from MiniMax.'),
          },
        });
        if (result?.ok) {
          if (status) status.textContent = t('成功 · 已合成 {count} 字节', { count: result.bytes });
        } else {
          if (status) status.textContent = result?.error || t('试听失败');
        }
      } catch (err) {
        if (status) status.textContent = err?.message || t('试听失败');
      }
      return;
  },
  'activate-minimax-voice': async ({ action, trigger, event }) => {
      // Delegate to the shared resolver (src/shared/minimaxVoiceResolver.js)
      // so the priority chain — cache valid / saved default / first
      // agent / nothing — is locked by node-side unit tests instead of
      // re-derived in browser logic. Fixes Codex C #14 (silent wipe)
      // and C #15 (stale cache wins over fresh save).
      const agentVoiceIds = allChatAgentProfiles()
        .map(a => a.minimaxVoiceId)
        .filter(Boolean);
      const savedDefault = getBootstrap()?.settings?.config?.minimaxVoiceId || '';
      const { voiceId, droppedStaleCache } = resolveActiveMinimaxVoiceId({
        cachedId: ttsVoice().customVoiceId,
        agentVoiceIds,
        savedDefault,
      });

      // If the cache no longer matches any valid voice, drop it now —
      // both in-memory and in localStorage — so a future activation
      // doesn't see the stale value again.
      if (droppedStaleCache) {
        setTtsVoice({ customVoiceId: '' });
        localStorage.removeItem('melo-tts-custom-voice-id');
      }

      if (!voiceId) {
        notify({level:'error',text:t('请先设置 MiniMax 音色：在「系统 → 连接器」填写默认音色 ID，或在 Agent 里指定。')});
        return;
      }

      setTtsVoice({ engine: 'api' });
      localStorage.setItem('melo-tts-engine', 'api');
      if (ttsVoice().customVoiceId !== voiceId) {
        setTtsVoice({ customVoiceId: voiceId });
        localStorage.setItem('melo-tts-custom-voice-id', voiceId);
      }
      api('/api/settings/model', {
        method: 'POST',
        body: {
          ttsProvider: 'minimax',
          ...minimaxTtsConfigPatchForVoice(voiceId),
        },
      }).then(payload => applyBootstrapPreservingDrafts(payload)).catch(() => {});
      render();
      return;
  },
};

export const customizeForms = {
  'skill-custom-create': async ({ form, event }) => {
      await handleCreateCustomSkill(form);
      return;
  },
  'skill-custom-update': async ({ form, event }) => {
      await handleUpdateCustomSkill(form);
      return;
  },
};

export { watchMcpStates, refreshAdvancedStatus, refreshDomainCookies, refreshSafetyAllowlist, refreshSkillMarkdown };
