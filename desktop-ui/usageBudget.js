import { billingTemplates } from './billingTemplates.js';
import { escapeHtml as e, t, ui } from './i18n.js';
import { nameAndNote, settingRow } from './settingRow.js';
const TEMPLATE_NAMES = { 'OpenAI management API': 'OpenAI 管理 API', 'Claude cost analytics': 'Claude 费用分析', 'DeepSeek balance': 'DeepSeek 余额' };
const row = (id, text, control) => settingRow({ id, ...nameAndNote(text), control });
export function renderUsageBudget(draft) {
  const p = draft.usageBudget || {}, price = p.prices?.[draft.model];
  const field = (key,label,value,type='number')=>row('budget-'+key, t(label), names=>`<input class="config-input" data-budget-field="${key}" ${names} type="${type}" ${type==='number'?'min="0" step="any"':''} value="${e(value ?? '')}">`);
  return ui`<details class="list-row-meta" data-usage-budget><summary>用量与预算</summary>
    <p>本机独立额度；其他设备请分配各自份额。Melo 外部调用不受此额度控制。未知费用不会当成零。</p>
    ${field('currency','币种',p.currency || 'USD','text')}${field('timeZone','预算时区',p.timeZone || 'UTC','text')}
    ${[['day.cost','每日金额上限'],['month.cost','每月金额上限'],['task.cost','每次任务金额上限'],['day.tokens','每日 Token 上限'],['month.tokens','每月 Token 上限'],['day.requests','每日请求次数上限'],['day.seconds','每日语音秒数上限']].map(([key,label])=>field('limit.'+key,label,p.limits?.find(l=>l.period+'.'+l.metric===key)?.max)).join('')}
    ${field('warning','提醒比例（0–1）',p.warning ?? 0.8)}
    <p>上限留空表示不限；填 0 表示停止新请求。修改额度后可以继续原任务。</p>
    <details data-budget-prices><summary>当前模型价格</summary>
    <p>价格仅用于此连接和当前模型。单位价格由你填写；历史调用保留当时价格。</p>
    ${[['input','普通输入 / 百万 Token',1e6],['output','输出 / 百万 Token',1e6],['cached','缓存读取 / 百万 Token',1e6],['cacheWrite','缓存写入 / 百万 Token',1e6],['seconds','语音 / 分钟',60],['images','每张图片',1],['requests','每次请求',1]].map(([metric,label,per])=>field('price.'+metric+'.'+per,label,price?.meters?.find(m=>m.metric===metric)?.price)).join('')}
    </details><details data-budget-reserve><summary>每次调用预留</summary>
    <p>发起前预留，结束后按服务回执结算。预留是估算，服务延迟或超出预留仍可能造成超额。金额或 Token 上限启用时，缺少必要计价或预留会暂停请求。</p>
    ${[['input','预留普通输入 Token'],['output','预留输出 Token'],['cached','预留缓存读取 Token'],['cacheWrite','预留缓存写入 Token'],['tokens','预留总 Token'],['seconds','预留语音秒数'],['images','预留图片数量']].map(([key,label])=>field('reserve.'+key,label,p.reserve?.[key])).join('')}
    </details><details><summary>其他计费单位</summary><p>可以导入包含任意模型和计费单位的价格配置，不受服务商名单限制。</p><label class="label">预算配置 JSON<textarea class="config-input" rows="4" data-budget-field="json">${e(draft.usageBudgetJSON ?? JSON.stringify(p,null,2))}</textarea></label></details>
  </details>`;
}
export function editUsageBudget(draft, target) {
  const key=target.dataset.budgetField;
  if(!key)return false;
  if(key==='json') { draft.usageBudgetJSON=target.value; return true; }
  const p = draft.usageBudget = structuredClone(draft.usageBudget || {});
  delete draft.usageBudgetJSON;
  const [kind,a,b]=key.split('.'), value=target.value.trim()===''?null:Number(target.value);
  if(kind==='limit') { p.limits=(p.limits||[]).filter(l=>!(l.period===a&&l.metric===b));if(value!==null)p.limits.push({period:a,metric:b,max:value}); }
  else if(kind==='price') {
    p.prices ||= {};const row=p.prices[draft.model] ||= {meters:[]};row.meters=row.meters.filter(m=>m.metric!==a);
    if(value!==null)row.meters.push({metric:a,price:value,per:Number(b)});
    if(!row.meters.length)delete p.prices[draft.model];
  } else if(kind==='reserve') { p.reserve||={};if(value===null)delete p.reserve[a];else p.reserve[a]=value; }
  else p[kind]=kind==='warning'?value:target.value;
  return true;
}
export function usageBudgetPayload(draft) {
  return draft.usageBudgetJSON === undefined ? draft.usageBudget : JSON.parse(draft.usageBudgetJSON);
}
export function renderUsageSummary(summary) {
  if (!summary) return '';
  return `<div role="status" data-usage-summary>${Object.entries(summary.totals||{}).map(([period,values])=>`<p>${e(t(period))}: ${e(values.estimatedCost===null?t('未知'):String(values.estimatedCost))} ${e(summary.currency)} · ${e(String(values.requests))} ${e(t('requests'))}</p>`).join('')}<p>${e(t('本机记录：{requests} 次；未知费用：{unknown} 次',{requests:summary.requests,unknown:summary.unknown}))}</p>${summary.limits.map(l=>`<p>${e(t(l.period))} · ${e(t(l.metric))}: ${e(l.unknown?t('未知'):String(l.used))} / ${e(String(l.max))}${l.warning?' ⚠':''}</p>`).join('')}</div>`;
}

export function renderBilling(draft) {
  return ui`<details class="list-row-meta"><summary>供应商账单与官方限额</summary>
    <p>官方记录可能延迟；与本机估价分开显示。管理凭证独立保存，不会自动使用推理密钥。未提供对应接口的能力只能去供应商控制台设置。</p>
    ${row('billing-template', t('接口模板'), names=>ui`<select class="config-select" data-billing-template ${names}><option value="">自定义 / 保留当前配置</option>${billingTemplates.map((v,i)=>`<option value="${i}">${e(t(TEMPLATE_NAMES[v.name] || v.name))}</option>`).join('')}</select>`)}
    ${row('billing-key', t('账单管理凭证'), names=>`<input class="config-input" type="password" name="billingKey" autocomplete="off" ${names} value="" placeholder="${e(t(draft.hasBillingKey?'已保存；留空保留':'使用具备对应权限的凭证'))}">`)}
    ${row('billing-clear', t('清除账单凭证'), names=>`<input type="checkbox" name="clearBillingKey" ${names} ${draft.clearBillingKey?'checked':''}>`)}
    <label class="label">官方接口配置 JSON<textarea class="config-input" name="billingConnectorJSON" rows="4">${e(draft.billingConnectorJSON ?? JSON.stringify(draft.billingConnector || {},null,2))}</textarea></label>
  </details>`;
}
export function applyBillingTemplate(draft, index) {
  if(!billingTemplates[index])return;
  draft.billingConnector=structuredClone(billingTemplates[index].schema);delete draft.billingConnectorJSON;
}
export function renderBillingActions(draft, disabled) {
  const caps=draft.billingConnector?.capabilities || {};
  const params=draft.billingParameters || '{}';
  let values={};try { values=JSON.parse(params); } catch {}
  const keys=[...new Set([...JSON.stringify(caps).matchAll(/\{\{([A-Za-z]+)\}\}/g)].map(m=>m[1]))];
  const labels={project:'项目 ID',keyID:'API Key ID',start:'开始时间（ISO）',end:'结束时间（ISO）',startUnix:'开始时间（Unix 秒）',endUnix:'结束时间（Unix 秒）',minorAmount:'官方限额（最小货币单位）',currency:'币种'};
  return ui`<details><summary>查询与设置官方额度</summary>
    <p>只列出当前连接配置的官方能力。官方限额不会替换 Melo 的本机额度。</p>
    ${keys.map(key=>row('billing-parameter-'+key, t(labels[key] || key), names=>`<input class="config-input" data-billing-parameter="${e(key)}" ${names} value="${e(values[key] ?? '')}">`)).join('')}
    <details><summary>高级参数</summary><label class="label">查询参数 JSON<textarea class="config-input" name="billingParameters" data-billing-parameters rows="3">${e(params)}</textarea></label></details>
    ${Object.keys(caps).map(op=>`<button type="button" class="small-button" data-action="llm-billing-${e(op)}" ${disabled}>${e(t({costs:'查询官方费用',balance:'查询余额',projects:'查询项目',limits:'读取官方限额',setLimit:'应用官方限额'}[op]))}</button>`).join('') || e(t('未配置官方接口；本机预算仍然可用。'))}
    ${caps.setLimit?ui`<label class="label"><input type="checkbox" data-billing-confirm>我确认将参数中的限额写入供应商</label>`:''}
    ${draft.billingSnapshot ? `<p>${e(draft.billingSnapshot.recordedAt)}${draft.billingSnapshot.partial?' · '+e(t('记录未完整；需要查询下一页。')):''}</p><div class="list-row-meta">${(draft.billingSnapshot.rows||[]).map(row=>`<p>${Object.entries(row).map(([key,value])=>`${e(key)}: ${e(value ?? t('未知'))}`).join(' · ')}</p>`).join('')}</div>`:''}
  </details>`;
}

const announced = new Set();
export function announceUsageBudgets(warnings, notify) {
  const fresh=(warnings||[]).filter(w=>{
    const key=JSON.stringify([w.connection,w.period,w.metric,w.max,w.day,w.unknown>0,w.used>=w.max]);
    if(announced.has(key))return false;announced.add(key);return true;
  });
  if(fresh.length)notify({level:'info',text:t('连接预算提醒：{names}。可在模型连接的“用量与预算”查看或调整。',{names:[...new Set(fresh.map(w=>w.name||w.connection))].join(', ')})});
}

export function renderUsageReconcile(summary, disabled = '', draft = {}) {
  const records = summary?.corrections ?? (summary?.recent || []).filter(r => r.cost === null || r.status === 'pending');
  if (!records.length) return '';
  const pages = Math.ceil(records.length / 25);
  const page = Math.max(0, Math.min(pages - 1, Number(draft.page) || 0));
  const visible = records.slice(page * 25, (page + 1) * 25);
  const pager = pages < 2 ? '' : `<select aria-label="${e(t('调用记录'))}" class="config-select" data-usage-correction="page">${Array.from({length:pages},(_,i)=>`<option value="${i}" ${i===page?'selected':''}>${i+1} / ${pages}</option>`).join('')}</select>`;
  return ui`<details ${draft.id || draft.page ? 'open' : ''}><summary>核对未知用量</summary><p>仅在已核对供应商记录后填写。原回执保留；仍在运行的请求不能修改。</p>
    ${pager}
    ${row('usage-record', t('调用记录'), names=>`<select class="config-select" data-usage-correction="id" ${names}><option value="">—</option>${visible.map(r=>`<option value="${e(r.id)}" ${draft.id===r.id?'selected':''}>${e(new Date(r.at).toLocaleString())} · ${e(r.model)} · ${e(r.status)} · ${e((r.missing || []).join(', '))} · ${e(r.id)}</option>`).join('')}</select>`)}
    ${row('usage-cost', t('已核对金额'), names=>`<input class="config-input" type="number" min="0" step="any" data-usage-correction="cost" ${names} value="${e(draft.cost ?? '')}">`)}
    <label class="label">已核对用量 JSON<textarea class="config-input" rows="2" data-usage-correction="quantities">${e(draft.quantities ?? '{}')}</textarea></label>
    <label class="label"><input type="checkbox" data-usage-correction="confirmed" ${draft.confirmed?'checked':''}>我已核对该调用的金额和用量</label>
    <button type="button" class="small-button" data-action="llm-usage-reconcile" ${disabled}>保存核对结果</button></details>`;
}
