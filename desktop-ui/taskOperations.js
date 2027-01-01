import { escapeHtml, t, ui } from './i18n.js';

export function renderTaskOperations(taskId,rows=[]) {
  const id=escapeHtml(taskId);
  return ui`<button class="small-button" data-action="task-operations" data-task-id="${id}">检查中断操作</button>${rows.map(row=>{
    if(row.status==='running')return ui`<p>${escapeHtml(row.toolId)} · ${escapeHtml(t('执行中'))}</p>`;
    if(row.status==='partial')return ui`<p>${escapeHtml(row.toolId)} · ${escapeHtml(t('部分完成'))}</p>`;
    if(!row.uncertain)return '';
    const retry=row.status==='uncertain' && row.retryAllowed===true && typeof row.key==='string' && /^[a-f0-9]{64}$/.test(row.key);
    const notice=ui`${escapeHtml(row.toolId)} · 执行效果不明。请先核对目标系统或文件。`;
    const evidence = [row.operationId, row.recoveryPath].filter(Boolean).join(' ');
    return ui`<p>${notice}${evidence ? ui`<code>${escapeHtml(evidence)}</code>` : ''}${retry ?
      ui`<button class="small-button" data-action="task-operation-retry" data-task-id="${id}" data-key="${row.key}">已核对未产生效果，允许重试</button>` : ''}</p>`;
  }).join('')}`;
}
