// The cards for one file operation, one command and one tool call. app.js keeps the
// queue and posts the answer; these functions only draw.
//
// fileSafetyGate.js sends `kind: 'file_safety'` with an operation (read / read_batch /
// write_new / write_overwrite / edit / move / delete / bash / bash_outside_sandbox) and
// checks every answer again, so nothing here widens what an answer allows:
//   - `persistentAllowed` and `taskScope` say which wider answers exist at all.
//   - Delete asks twice; the second card compares the typed text with expectedConfirmation.
import { t, ui } from '../../i18n.js';
import { agentLabel } from '../../serverCopy.js';
import { toolName } from '../../executionText.js';
import { getBootstrap, escapeHtml } from './context.js';
import { answer, approvalCard, wholeText } from './card.js';

// The gate's own code stays beside its name, so an unknown code is still readable.
const SENSITIVE_PATHS = {
  system: '系统文件', credential: '登录凭据', melo_internal: 'Melo 自己的数据',
};
const COMMAND_RISKS = {
  delete: '删除文件', move: '移动文件', overwrite: '覆盖文件', truncate: '清空文件', append: '追加内容',
  in_place_edit: '直接修改文件', reset_repo: '丢弃仓库里的改动', nested_shell: '嵌套的命令', code_execution: '运行代码',
  argv_rewrite: '从参数里拆出命令运行', unknown: '无法判断影响',
};
const withCode = (names, code) => names[code] ? t('{name}（{code}）', { name: t(names[code]), code }) : String(code || 'unknown');

// Which Agent asks, by the name the person knows it by.
const askingAgent = id => agentLabel(getBootstrap()?.customize?.agents?.find(agent => agent.id === id)) || id || 'Agent';

// Characters that break the line or turn the reading direction could make a name read as another one.
const shown = text => String(text ?? '').replace(/[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, char => `\\u{${char.codePointAt(0).toString(16)}}`);
const fileName = path => shown(String(path || '').split('/').pop() || path);
const parentFolder = path => path.split('/').slice(0, -1).join('/');

/** The path below the workspace ('' for the workspace itself), or null when the full path has to be on the card. */
function belowWorkspace(path, workspace) {
  if (!path || !workspace) return null;
  if (path === workspace) return '';
  return path.startsWith(`${workspace}/`) ? path.slice(workspace.length + 1) : null;
}

const folderText = folder => folder ? t('工作区的 {folder} 文件夹', { folder: shown(folder) }) : t('这个工作区');
const outsideText = () => t('工作区外的文件夹');
const placeBadge = inside => inside
  ? ui`<span class="file-safety-badge is-ok">工作区内</span>`
  : ui`<span class="file-safety-badge is-warn">工作区外</span>`;
const pathRow = (label, path, badge = '') => `<div class="file-safety-row"><strong>${escapeHtml(label)}</strong> <code>${escapeHtml(shown(path))}</code> ${badge}</div>`;
const warning = text => `<div class="file-safety-warn">⚠ ${escapeHtml(text)}</div>`;
const symlinkWarning = (through, real) => through
  ? ui`<div class="file-safety-warn">⚠ 路径经过符号链接，实际位置： <code>${escapeHtml(shown(real || '?'))}</code></div>` : '';

// Each function answers: `title`, `subtitle`, `body` (always in view) and `details` (long paths that add nothing to the subtitle).

function oneFile(operation, payload, agent, whole) {
  const inside = payload.withinWorkspace === true;
  const below = inside && !payload.hasSymlinkInChain && !payload.sensitive ? belowWorkspace(payload.path, payload.workspacePath) : null;
  const place = below !== null ? folderText(parentFolder(below)) : inside ? t('这个工作区') : outsideText();
  const name = fileName(payload.path);
  const copy = {
    read: () => [t('读取文件：{name}', { name }), t('{agent} 想读取{place}里的文件', { agent, place })],
    write_new: () => payload.isDirectory
      ? [t('新建文件夹：{name}', { name }), t('{agent} 想建在{place}', { agent, place })]
      : [t('新建文件：{name}', { name }), t('{agent} 想写进{place}', { agent, place })],
    write_overwrite: () => [t('覆盖文件：{name}', { name }), t('{agent} 想改动{place}里的文件', { agent, place })],
    edit: () => [t('编辑文件：{name}', { name }), t('{agent} 想改动{place}里的文件', { agent, place })],
  }[operation]();
  const path = pathRow(t('路径：'), payload.path || '', below === null ? placeBadge(inside) : '');
  const bytes = operation === 'read' ? payload.size : payload.contentSize;
  const size = bytes == null || payload.isDirectory ? '' : operation === 'read'
    ? ui`<div class="file-safety-row"><strong>大小：</strong> ${bytes} 字节</div>`
    : ui`<div class="file-safety-row"><strong>写入后大小：</strong> ${bytes} 字节</div>`;
  const preview = payload.isDirectory ? '' : payload.diffPreview ? whole(payload.diffPreview, operation === 'edit' ? t('差异') : t('差异预览'))
    : payload.contentPreview ? whole(payload.contentPreview, t('内容预览'))
      : payload.oldExcerpt || payload.newExcerpt ? whole(`- ${payload.oldExcerpt || ''}\n+ ${payload.newExcerpt || ''}`, t('替换内容')) : '';
  return {
    title: copy[0], subtitle: copy[1],
    body: [
      below === null ? path : '',
      symlinkWarning(payload.hasSymlinkInChain, payload.realPath),
      payload.sensitive ? ui`<div class="file-safety-warn">⚠ 敏感路径：${escapeHtml(withCode(SENSITIVE_PATHS, payload.category))}。只允许这一次，不能对整个对话放行。</div>` : '',
      operation === 'read' && payload.exists === false ? ui`<div class="file-safety-warn">文件还不存在，读取会失败。</div>` : '',
      preview,
      preview && below !== null ? '' : size,
      payload.diffHidden ? ui`<div class="file-safety-warn" data-approval-hidden>⚠ 被替换的原文还有 ${payload.diffHidden} 个字符没有显示在这里，请打开文件查看。新内容已完整显示。</div>` : '',
    ],
    details: below === null ? [] : [path, preview ? size : ''],
  };
}

function manyFiles(payload, agent) {
  const inside = payload.withinWorkspace === true, count = payload.fileCount || 0;
  const below = inside && !payload.hasSymlinks ? belowWorkspace(payload.dir, payload.workspacePath) : null;
  const dir = payload.dir ? pathRow(t('目录：'), payload.dir, below === null ? placeBadge(inside) : '') : '';
  return {
    title: t('读取 {count} 个文件', { count }),
    subtitle: t('{agent} 想读取{place}里的文件', { agent, place: below !== null ? folderText(below) : inside ? t('这个工作区') : outsideText() }),
    body: [
      below === null ? dir || placeBadge(inside) : '',
      payload.hasSymlinks ? ui`<div class="file-safety-warn">⚠ 其中有路径经过符号链接。</div>` : '',
      payload.byteRange ? ui`<div class="file-safety-row"><strong>字节范围：</strong> ${escapeHtml(JSON.stringify(payload.byteRange))}</div>` : '',
      Array.isArray(payload.extensions) && payload.extensions.length ? ui`<div class="file-safety-row"><strong>扩展名：</strong> ${escapeHtml(payload.extensions.join(', '))}</div>` : '',
      Array.isArray(payload.sample) && payload.sample.length ? ui`<div class="approval-caption"><strong>部分文件（${payload.sample.length}）</strong></div><pre class="tool-permission-args" tabindex="0">${escapeHtml(payload.sample.map(s => below !== null ? belowWorkspace(s.lexicalPath, payload.workspacePath) ?? s.lexicalPath : s.lexicalPath + (s.realPath !== s.lexicalPath ? ` → ${s.realPath}` : '')).join('\n'))}</pre>` : '',
    ],
    details: [below === null ? '' : dir],
  };
}

function move(payload, agent) {
  const { src = '', dst = '' } = payload, inside = payload.withinWorkspace === true;
  const plain = inside && !payload.srcHasSymlinkInChain && !payload.dstHasSymlinkInChain;
  const from = plain ? belowWorkspace(src, payload.workspacePath) : null, to = plain ? belowWorkspace(dst, payload.workspacePath) : null;
  const short = from !== null && to !== null;
  const rows = (a, b, badge = '') => pathRow(t('从：'), a) + pathRow(t('到：'), b, badge);
  return {
    title: parentFolder(src) === parentFolder(dst) ? t('重命名：{name}', { name: fileName(src) }) : t('移动：{name}', { name: fileName(src) }),
    subtitle: inside ? t('{agent} 想移动{place}里的文件', { agent, place: t('这个工作区') }) : t('{agent} 想移动文件，涉及工作区外的位置', { agent }),
    body: [
      short ? rows(from, to) : rows(src, dst, placeBadge(inside)),
      symlinkWarning(payload.srcHasSymlinkInChain, payload.srcRealPath),
      symlinkWarning(payload.dstHasSymlinkInChain, payload.dstRealPath),
    ],
    details: [short ? rows(src, dst) : ''],
  };
}

function remove(payload, agent, whole) {
  const paths = Array.isArray(payload.paths) ? payload.paths : [], inside = payload.withinWorkspace === true;
  const confirm = payload.stage === 'confirm', one = paths.length === 1, name = fileName(paths[0]), count = paths.length;
  const expected = escapeHtml(payload.expectedConfirmation || '');
  const title = one ? (confirm ? t('确认删除：{name}', { name }) : t('删除：{name}', { name }))
    : confirm ? t('确认删除 {count} 个项目', { count }) : t('删除 {count} 个项目', { count });
  return {
    title,
    subtitle: t('{agent} 想删除{place}里的文件', { agent, place: inside ? t('这个工作区') : outsideText() }),
    body: [
      inside ? '' : `<div class="file-safety-row">${placeBadge(false)}</div>`,
      payload.hasSymlinks ? ui`<div class="file-safety-warn">⚠ 至少有一个路径经过符号链接。</div>` : '',
      whole(paths.join('\n'), t('要删除的项目：')),
      payload.reason ? ui`<div class="file-safety-row"><strong>原因：</strong> ${escapeHtml(payload.reason)}</div>` : '',
      confirm
        ? ui`<div class="file-safety-row">请输入 <code>${expected}</code> 确认：</div>
             <input type="text" class="file-safety-confirm-input" data-file-safety-confirm-input aria-label="${escapeHtml(title)}" placeholder="${expected}" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" />`
        : ui`<div class="file-safety-row">文件会移到 <code>.melo-trash/</code>，可以找回。确认后还要输入文字才会执行。</div>`,
    ],
    details: [],
  };
}

function command(operation, payload, agent, whole) {
  const outsideSandbox = operation === 'bash_outside_sandbox', cwd = payload.effectiveCwd;
  const linked = Boolean(cwd && payload.realCwd && payload.realCwd !== cwd);
  const below = payload.cwdInsideWorkspace === true && !linked ? belowWorkspace(cwd, payload.workspacePath) : null;
  const risks = Array.isArray(payload.risks) ? payload.risks : [], refused = Array.isArray(payload.refusedPaths) ? payload.refusedPaths : [];
  const folders = [
    payload.workspacePath ? pathRow(t('工作区：'), payload.workspacePath) : '',
    cwd ? pathRow(t('运行目录：'), cwd, payload.cwdInsideWorkspace === false ? placeBadge(false) : '') : '',
  ].join('');
  return {
    title: outsideSandbox ? t('在沙箱外运行一次？') : t('运行终端命令'),
    subtitle: !cwd ? t('{agent} 想运行这条命令', { agent })
      : t('{agent} 想在{place}运行这条命令', { agent, place: below !== null ? folderText(below) : payload.cwdInsideWorkspace === true ? t('这个工作区') : outsideText() }),
    body: [
      risks.length && !outsideSandbox ? ui`<div class="file-safety-warn">⚠ 发现 ${risks.length} 项风险：${escapeHtml(risks.map(risk => withCode(COMMAND_RISKS, risk.kind)).join(t('、')))}</div>` : '',
      payload.sandbox === 'unavailable' ? ui`<div class="file-safety-warn">系统沙箱未启用，这条命令会直接以你的账号权限运行。</div>` : '',
      outsideSandbox && payload.alreadyRan ? ui`<div class="file-safety-row">系统沙箱拦下了这条命令要做的一部分，所以它没有成功。</div>` : '',
      outsideSandbox ? warning(payload.alreadyRan
        ? t('允许后，它会从头再运行一次，能读写你账号里的所有文件，已经做过的步骤会重复。')
        : t('它在沙箱里无法完成。允许后，它能读写你账号里的所有文件。')) : '',
      below === null ? folders : '',
      symlinkWarning(linked, payload.realCwd),
      whole(payload.command),
      refused.length ? whole(refused.join('\n'), t('被拦下的位置'), 'refused') : '',
    ],
    details: [below === null ? '' : folders],
  };
}

function describe(operation, payload, agent, whole) {
  switch (operation) {
    case 'read': case 'write_new': case 'write_overwrite': case 'edit': return oneFile(operation, payload, agent, whole);
    case 'read_batch': return manyFiles(payload, agent);
    case 'move': return move(payload, agent);
    case 'delete': return remove(payload, agent, whole);
    case 'bash': case 'bash_outside_sandbox': return command(operation, payload, agent, whole);
    default: return { title: t('文件操作'), subtitle: t('文件操作需要你的确认'), body: [whole(JSON.stringify(payload, null, 2))], details: [] };
  }
}

/** The card for one queued request of kind 'file_safety'. */
export function renderFileSafetyCard(entry) {
  const { requestId, operation = '', payload = {} } = entry, id = `data-request-id="${escapeHtml(requestId)}"`;
  const whole = (text, label = '', part = 'text') => wholeText(String(text || ''), `${requestId}:${part}`, label);
  const { title, subtitle, body, details } = describe(operation, payload, askingAgent(entry.agentId || payload.agentId), whole);
  const { taskScope } = payload, persistent = payload.persistentAllowed === true, isCommand = operation === 'bash';
  const confirm = operation === 'delete' && payload.stage === 'confirm';
  const paths = [...details, taskScope && !isCommand ? pathRow(t('工作区：'), taskScope.workspace) : ''].join('');
  const always = !persistent || payload.isDirectory ? t('始终允许') : isCommand ? t('始终允许这条命令') : t('始终允许这个文件');
  const alwaysNote = !persistent ? t('此操作需要逐次确认，不支持长期授权。')
    : isCommand ? t('只保存此固定 npm 命令、Agent与真实工作目录；package.json 变化后重新确认，不放行其他命令。')
      : t('长期授权仅限当前文件、操作、Agent与项目，重启后仍有效，可在「系统 → 安全」撤销。');
  return approvalCard({
    requestId, title, subtitle, body: body.join(''), error: entry.confirmError, submitting: entry.submitting, shell: 'file-safety-shell',
    answers: answer(confirm ? t('确认删除') : t('允许这一次'), `data-action="${confirm ? 'file-safety-confirm-delete' : 'file-safety-allow'}" data-scope="once" ${id}`, { primary: true })
      + (taskScope ? answer(t('这次任务都允许'), `data-action="file-safety-allow" data-scope="task" ${id}`) : '')
      + answer(t('拒绝'), `data-action="file-safety-deny" ${id}`),
    note: taskScope ? escapeHtml(taskScope.kind === 'workspace-write'
      ? t('本次任务内允许修改此工作区的普通文件；不含删除、敏感路径和其他 Agent。取消或任务结束后失效。')
      : t('本次任务内允许此固定命令；目录或 package.json 改变后重新确认。取消或任务结束后失效。')) : '',
    foot: answer(always, `data-action="file-safety-allow" data-scope="file" data-persistent="1" ${id} ${persistent ? '' : 'disabled'}`)
      + `<p class="approval-note">${escapeHtml(alwaysNote)}</p>`
      + (paths ? ui`<details class="approval-paths"><summary>看完整路径</summary>${paths}</details>` : ''),
  });
}

/** The card for one queued call of a tool that asks before it runs. */
export function renderToolCard(entry) {
  const { requestId, toolId, args } = entry, ids = `data-request-id="${escapeHtml(requestId)}" data-tool-id="${escapeHtml(toolId)}"`;
  return approvalCard({
    requestId, title: t('使用工具：{tool}', { tool: toolName(toolId) }), subtitle: t('{agent} 想调用 {tool}', { agent: askingAgent(entry.agentId), tool: toolId }),
    body: wholeText(args && Object.keys(args).length ? JSON.stringify(args, null, 2) : t('（没有参数）'), `${requestId}:text`),
    error: entry.confirmError, submitting: entry.submitting,
    answers: answer(t('允许这一次'), `data-action="tool-permission-allow-once" ${ids}`, { primary: true }) + answer(t('拒绝'), `data-action="tool-permission-deny" ${ids}`),
    foot: answer(t('始终允许此工具'), `data-action="tool-permission-allow-always" ${ids}`)
      + `<p class="approval-note">${escapeHtml(t('保存到当前 Agent、项目与真实工作目录；没有项目时只限这个 Agent 的非项目对话。可在「系统 → 安全」撤销，文件与命令仍按具体操作检查。'))}</p>`,
  });
}
