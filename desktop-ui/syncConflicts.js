import { t, ui } from './i18n.js';
const labels={agent:'Agent',project:'项目',knowledge:'知识',conversation:'对话设置',message:'回复来源'};
const fields={name:'名称',title:'标题',subtitle:'一句话描述',content:'内容',instructions:'回复要求 / 项目指引',goal:'目标',identity:'身份',soul:'回复风格',systemPrompt:'补充要求',symbol:'图标样式',model:'模型',agentId:'Agent',projectId:'项目',chatId:'对话'};
// Both tables are authored Chinese keys; translate at use (desktop-ui/translations.js has every value).
export function describeSyncVersion(value) {
  if(value.kind==='project-memory-v1') {
    try {const fact=JSON.parse(value.content);return `${fact.text}\n${fact.scope} · ${fact.status}\n${fact.updatedAt}`;}catch{}
  }
  const lines=[];
  for(const [key,label] of Object.entries(fields))if(typeof value[key]==='string'&&value[key])lines.push(t('{label}：{value}',{label:t(label),value:value[key]}));
  if(Object.hasOwn(value,'deleted'))lines.push(t('知识状态：{state}',{state:value.deleted?t('已删除'):t('可选用')}));
  if(Object.hasOwn(value,'archived'))lines.push(t('项目状态：{state}',{state:value.archived?t('项目已归档'):t("进行中")}));
  if(value.avatarData)lines.push(t('头像：已保存自定义头像'));
  if(value.knowledgeIds?.length)lines.push(t('选用知识：{items}',{items:value.knowledgeIds.join(t('、'))}));
  if(value.model&&typeof value.model==='object')lines.push(t('连接：{connection}',{connection:value.model.name || value.model.baseURL || t('本机连接')})+'\n'+t('模型：{model}',{model:value.model.model}));
  if(value.agentOverrides&&Object.keys(value.agentOverrides).length)lines.push(t('项目Agent：{agents}',{agents:Object.values(value.agentOverrides).map(a=>describeSyncVersion(a)).join('\n')}));
  if(value.agent)lines.push(t('回复Agent：{agent}',{agent:value.agent.name}));
  for(const model of value.models || [])lines.push(t('请求模型：{requested}',{requested:model.requestedModel})+'\n'+t('服务返回：{reported}',{reported:model.reportedModel || t('未提供')}));
  if(value.scene)lines.push(t('执行状态：{status}',{status:value.scene.status})+'\n'+t('来源：{sources}',{sources:value.scene.sources.map(s=>`${s.title} · ${s.url}${s.cited?t('（已引用）'):''}`).join('\n')}));
  for(const stage of [...(value.scene?.operations || []),...(value.scene?.pipeline || [])])lines.push(`${stage.name} · ${stage.status}\n${stage.input || ''}\n${stage.output || stage.resultSummary || ''}`);
  return lines.join('\n\n') || t('没有附加内容');
}
export function renderSyncConflicts(records=[],escape,settings=false) {
  if(!records.length)return '';
  return ui`<details class="sync-conflicts"><summary>有 ${records.length} 项跨设备修改冲突 · 所有版本均已保留</summary><p>以下内容尚未互相覆盖。选择要继续使用的版本，下次同步会把选择发送到其他设备。</p>${records.map(row=>ui`<details><summary>${t(labels[row.kind] || '记录')} · ${escape(row.versions[0]?.value?.name || row.versions[0]?.value?.title || row.id)}</summary><div class="sync-version-grid">${row.versions.map((version,index)=>ui`<section><strong>版本 ${index+1}</strong>${version.value.avatarData?ui`<img alt="此版本的头像" width="56" height="56" src="data:image/jpeg;base64,${escape(version.value.avatarData)}">`:""}<pre>${escape(describeSyncVersion(version.value))}</pre><button class="small-button" data-action="resolve-sync-conflict" data-settings="${settings==='project-memory'?'project-memory':settings?'true':'false'}" data-kind="${escape(row.kind)}" data-id="${escape(row.id)}" data-index="${index}">采用版本 ${index+1}</button></section>`).join('')}</div></details>`).join('')}</details>`;
}
