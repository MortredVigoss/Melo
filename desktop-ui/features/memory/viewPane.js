// Customize → Memory pane (architecture plan P2, 2026-10-19). Moved out of
// desktop-ui/app.js byte-for-byte first; it now reads the feature's own state.
import { t, ui } from '../../i18n.js';
import { formatRelative } from '../../format.js';
import { renderMemoryFacts } from './viewFacts.js';
import { escapeHtml } from './context.js';
import { memoryState } from './state.js';
import { memoryFactEdit, refreshMemoryStatus } from './controller.js';

function fmtMemoryBytes(n) {
  if (n == null) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

function renderMemoryPane() {
  const { loading, loaded, snapshot, error, wipeConfirmOpen, wipeInFlight, wipeResult } = memoryState.memoryStatus;
  if (!loaded && !loading && !error) {
    // Kick off the first fetch; re-render happens inside refreshMemoryStatus.
    Promise.resolve().then(refreshMemoryStatus);
  }
  const content = (() => {
    if (loading && !snapshot) {
      return ui`<div class="empty-state compact">正在检查记忆…</div>`;
    }
    if (error) {
      return ui`<div class="alert compact-alert">${escapeHtml(error)}</div>`;
    }
    if (!snapshot) {
      return ui`<div class="empty-state compact">还没有状态，点击刷新检查。</div>`;
    }
    const s = snapshot;
    const drift = s.embedding?.drift || {};
    const diagnosis = memoryState.memoryStatus.diagnosis;
    const needsRebuild = diagnosis ? diagnosis.issues.some(issue => ['model_changed', 'missing_index'].includes(issue.code)) : drift.hasDrift;
    const semanticStatus = diagnosis?.available === false ? t('暂不可用') : needsRebuild ? t('需要重建') : diagnosis?.available ? t('检测通过') : drift.inferredProvider ? t('已配置 · 待检测') : drift.probeAttempted ? t('暂不可用') : t('未检测');
    const metaRows = s.meta
      ? Object.entries(s.meta)
          .map(([k, v]) => ui`<div class="meta-label">${escapeHtml(k)}</div><div class="mono">${escapeHtml(String(v))}</div>`)
          .join('')
      : ui`<div class="list-row-meta">还没有内容</div>`;
    return ui`
      <div class="detail-card memory-card">
        <div class="header-row">
          <div>
            <h1 class="page-title compact">记忆</h1>
            <p class="page-kicker">查看 Melo 记住了什么，以及哪些检索能力当前可用。</p>
          </div>
          <div class="inline-actions">
            <button class="small-button" data-action="refresh-memory-status">刷新</button>
          </div>
        </div>

        ${s.derivedIndex ? ui`<p class="page-kicker" role="status" aria-live="polite">${escapeHtml(({ready:t('最近保存的内容已进入检索索引'),pending:t('内容已保存，检索索引正在后台更新'),deferred:t('内容已保存，索引更新暂缓，稍后自动重试'),inline:t('当前以本机同步方式更新索引')})[s.derivedIndex.status] || t('正在检查索引状态'))}</p>` : ''}
        ${drift.hasDrift ? ui`
          <div class="alert compact-alert">
            <strong>检测到嵌入模型变更。</strong>
            ${escapeHtml(t('已存向量由 {stored} 写入，当前服务报告为 {provider}。旧向量重建前，召回质量可能下降。', { stored: drift.stored || '?', provider: drift.inferredProvider || '?' }))}
          </div>
        ` : ''}

        <div class="quality-status-grid">
          <div class="quality-status-card"><span>已保存记忆</span><strong>${s.counts.memories ?? '—'}</strong><small>记录保存在本机</small></div>
          <div class="quality-status-card"><span>关键词索引</span><strong>${s.counts.memoriesFts == null ? t('未确认') : s.counts.memoriesFts > 0 ? t('已建立') : t('等待内容')}</strong><small>可按文字检索已有记录</small></div>
          <div class="quality-status-card"><span>语义检索</span><strong>${semanticStatus}</strong><small>${diagnosis?.available === false ? t('当前使用关键词检索；已有文字记忆保留') : diagnosis?.available ? t('以实际检索结果为准') : t('点击检测模型，验证检索是否可用')}</small></div>
        </div>
        <section class="quality-details">
          <h3 class="subsection-title">检索模型与索引</h3>
          <p>模型就绪后会在后台分批建立索引。需要修复时可安全重建，原文与旧索引保留到新索引通过验证。</p>
          <div class="inline-actions"><button class="small-button" data-action="memory-diagnose" ${memoryState.memoryStatus.repairBusy ? 'disabled' : ''}>检测模型</button>
          <button class="small-button" data-action="memory-repair" ${memoryState.memoryStatus.repairBusy ? 'disabled' : ''}>${s.repair?.completed && s.repair.status !== 'complete' ? t('继续修复') : t('安全重建索引')}</button>
          ${memoryState.memoryStatus.repairBusy ? ui`<button class="small-button" data-action="memory-pause">本批完成后暂停</button>` : ''}</div>
          ${s.repair ? ui`<p role="status" aria-live="polite">${escapeHtml(s.repair.status === 'complete' ? t('已验证并切换') : s.repair.status === 'failed' ? t('修复暂停') : t('待继续'))} · ${s.repair.completed}/${s.repair.total} · ${escapeHtml(s.repair.error || s.repair.note || '')}</p>` : ''}
          ${memoryState.memoryStatus.diagnosis ? ui`<p role="status" aria-live="polite">${escapeHtml(memoryState.memoryStatus.diagnosis.available ? t('实际嵌入请求成功') : t('关键词检索模式'))} · ${escapeHtml(memoryState.memoryStatus.diagnosis.issues.map(i => i.message).join(' '))}</p>` : ''}
          <p>Melo 内置多语言嵌入模型，在本机后台运行，无需安装其他软件。模型资源随应用提供；检索不会自动调用外部服务。</p>
        </section>
        ${renderMemoryFacts(memoryState.memoryFacts,{query:memoryState.memoryFactQuery,editing:memoryState.memoryFactEditing,busy:memoryState.memoryFactBusy,draft:memoryState.memoryFactDraft,session:memoryFactEdit,feedback:memoryState.memoryFactFeedback})}
        <details class="quality-details"><summary>技术详情与维护</summary>
        <div class="meta-block-label">存储</div>
        <div class="meta-grid">
          <div><div class="meta-label">路径</div><div class="mono small">${escapeHtml(s.store.path)}</div></div>
          <div><div class="meta-label">是否存在</div><div>${s.store.exists ? t('是') : t('否')}</div></div>
          <div><div class="meta-label">大小</div><div>${fmtMemoryBytes(s.store.sizeBytes)}</div></div>
          <div><div class="meta-label">记忆条数</div><div>${s.counts.memories ?? '—'}</div></div>
          <div><div class="meta-label">关键词索引条数</div><div>${s.counts.memoriesFts ?? '—'}</div></div>
          <div><div class="meta-label">向量条数</div><div>${s.counts.vecMemories ?? '—'}</div></div>
          <div><div class="meta-label">嵌入缓存</div><div>${s.counts.embeddingCache ?? '—'}</div></div>
        </div>

        <div class="meta-block-label">嵌入模型</div>
        <div class="meta-grid">
          <div><div class="meta-label">服务</div><div class="mono">${escapeHtml(s.embedding.provider)}</div></div>
          <div><div class="meta-label">维度（设置值）</div><div>${s.embedding.dimsConfigured}</div></div>
          <div><div class="meta-label">模型（已存向量）</div><div class="mono">${escapeHtml(s.embedding.storedModelId || t('还没有记录'))}</div></div>
          <div><div class="meta-label">模型（当前）</div><div class="mono">${escapeHtml(drift.inferredProvider || (drift.probeAttempted ? t('服务不可用') : t('没有检测')))}</div></div>
        </div>

        <div class="meta-block-label">检索调节（环境变量）</div>
        <div class="meta-grid">
          <div><div class="meta-label">MMR λ</div><div class="mono">${s.tuning.mmrLambda}</div></div>
          <div><div class="meta-label">时间衰减半衰期</div><div class="mono">${t('{count} 天', { count: s.tuning.recencyHalfLifeDays })}</div></div>
        </div>
        <p class="list-row-meta">
          要改这两项，请在启动 Melo 时设置环境变量 <span class="mono">MELO_MMR_LAMBDA</span> 和 <span class="mono">MELO_RECENCY_HALF_LIFE_DAYS</span>。
        </p>

        <div class="meta-block-label">后台整理</div>
        <div class="meta-grid">
          <div><div class="meta-label">目录</div><div class="mono small">${escapeHtml(s.dreams.dir)}</div></div>
          <div><div class="meta-label">数量</div><div>${s.dreams.count}</div></div>
          <div><div class="meta-label">最近一份</div><div class="mono">${escapeHtml(s.dreams.latest?.name || '—')}</div></div>
          <div><div class="meta-label">最近写入</div><div>${formatRelative(s.dreams.latest?.mtimeMs, '—')}</div></div>
        </div>

        <div class="subsection">
          <div class="meta-block-label">维护</div>
          <div class="toggle-row">
            <div>
              <div class="list-row-title">清空已存向量</div>
              <div class="list-row-meta">
                清空每条记忆的向量（<span class="mono">embedding</span> 列和 <span class="mono">vec_memories</span> 表），记忆本身不受影响。下次建立索引时会用当前服务重新生成。只在主动更换嵌入服务后使用。
              </div>
            </div>
            <button class="small-button is-danger" data-action="memory-wipe-open" ${wipeInFlight ? 'disabled' : ''}>
              清空向量…
            </button>
          </div>
          ${wipeConfirmOpen ? ui`
            <div class="alert compact-alert">
              <div><strong>这会清空所有已存向量。</strong> 记忆条目和设置不受影响。</div>
              <div class="inline-actions block-gap">
                <button class="small-button is-danger" data-action="memory-wipe-confirm" ${wipeInFlight ? 'disabled' : ''}>
                  ${wipeInFlight ? t('正在清空…') : t('确认清空向量')}
                </button>
                <button class="small-button" data-action="memory-wipe-cancel" ${wipeInFlight ? 'disabled' : ''}>取消</button>
              </div>
            </div>
          ` : ''}
          ${wipeResult ? ui`<div class="list-row-meta block-gap">${escapeHtml(wipeResult)}</div>` : ''}
        </div>

        <div class="subsection">
          <div class="meta-block-label">内部记录（_meta）</div>
          <div class="meta-grid">${metaRows}</div>
        </div>
        </details>
      </div>
    `;
  })();
  return ui`<div class="customize-pane">${content}</div>`;
}

export { renderMemoryPane };
