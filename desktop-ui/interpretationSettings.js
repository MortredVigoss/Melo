import { escapeHtml, t, ui } from './i18n.js';
import { EditSession, renderEditActions, paintEditActions } from './settingsEdit.js';
import { settingRow } from './settingRow.js';

// Who reads what the user means, one choice per kind of judgement. The host
// sends the rows (names, choices, defaults); this page only words them.
const LABELS = { intent: '任务类型和风险', routing: '是否需要查资料', restrictions: '你说了不许做的事', authorization: '操作手机和生成图片的许可',
  continuation: '是否接着上一件事', delivery: '要交付什么', skills: '自动选用技能', memory: '整理记忆' };
const MODES = { rules: '旧规则', shadow: '只对比', model: '模型判断' };
const PREFIX = 'interpretation-settings';
const session = new EditSession();
let draft = null, message = '';

// An empty choice follows the default, also after a later version changes it.
const savedChoices = rows => Object.fromEntries(rows.map(row => [row.family, row.saved || '']));

export function renderInterpretationSettings(config = {}) {
  const rows = config.interpretationSettings || [];
  if (!rows.length) return '';
  if (!session.editing && session.status !== 'saving') draft = savedChoices(rows);
  const option = (value, label, chosen) => '<option value="' + value + '" ' + (chosen === value ? 'selected' : '') + '>' + escapeHtml(label) + '</option>';
  return ui`<section class="surface-card settings-card" data-interpretation-settings data-neural-key="interpretation-${session.revision}"><h2 class="pane-title">意图判断</h2>
    <p class="page-kicker">每一类单独选择由旧规则还是由模型来理解你的话。用模型判断或只对比时，每条消息会多发一次小请求，计入所选连接的用量。</p>
    <div class="settings-card-notes"><p>默认按当前连接显示：评测过的模型读得准的几类由模型判断，没有评测过的模型先用旧规则。</p>
    <p>只对比：仍按旧规则处理，另外在本机记录模型的不同判断。</p>
    <p>由模型判断但模型没有答复时，这条消息改用旧规则判断。限制或许可没读出来时，联网、操作手机或生成图片前会先问你。连接设了用量上限时，这个请求也算进上限。</p></div>
    ${renderEditActions(session, { prefix: PREFIX })}
    <fieldset class="settings-connection-fields" ${session.editing ? '' : 'disabled'}>
    ${rows.map(row => settingRow({ id: 'interpretation-' + row.family, label: t(LABELS[row.family] || row.family), notes: [row.overridden && t('环境覆盖') + ' (MELO_INTERPRETATION)'],
      control: names => '<select class="config-select" name="' + escapeHtml(row.family) + '" ' + names + (row.overridden ? ' disabled' : '') + '>' + (row.overridden ? option(row.value, t(MODES[row.value]), row.value)
        : option('', t('默认（{0}）', { 0: t(MODES[row.default]) }), draft[row.family]) + row.modes.map(mode => option(mode, t(MODES[mode]), draft[row.family])).join('')) +
      '</select>' })).join('')}
    </fieldset>
    <p role="status" aria-live="polite">${escapeHtml(message)}</p></section>`;
}

export function editInterpretationSettings(target) {
  const root = target.closest?.('[data-interpretation-settings]');
  if (!root) return false;
  if (!session.editing || target.disabled || !Object.hasOwn(draft, target.name)) return true;
  draft[target.name] = target.value;
  session.change(); message = '';
  paintEditActions(root.querySelector('.settings-edit-toolbar'), session, { prefix: PREFIX });
  return true;
}

export async function handleInterpretationSettings(action, { api, render, refresh }) {
  if (!action?.startsWith(PREFIX + '-')) return false;
  if (session.status === 'saving') return true;
  if (action.endsWith('-edit')) { session.begin(); message = ''; render(); return true; }
  if (action.endsWith('-cancel')) { session.cancel(); draft = null; message = t('已取消修改'); render(); return true; }
  if (!action.endsWith('-save') || !session.start()) return true;
  const interpretation = Object.fromEntries(Object.entries(draft).map(([family, mode]) => [family, mode || null]));
  render();
  try {
    await api('/api/settings/model', { method: 'POST', body: { interpretation } });
    session.saved(); message = t('已保存'); await refresh();
  } catch (error) { session.failed(error); message = error.message; }
  finally { render(); }
  return true;
}
