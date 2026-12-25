// What an approval card may never lose, whatever it looks like: the whole text the
// user decides on, every warning in view, the full path whenever the place is not
// plainly the workspace, and the reach of each wider permission in words.
import { setLanguage } from '../../i18n.js';
setLanguage('zh-CN');
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { bindApprovalsContext } from './context.js';
import { renderFileSafetyCard, renderToolCard } from './operationCard.js';

const { document } = new JSDOM('<!doctype html><body></body>').window;
const escapeHtml = value => String(value ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
bindApprovalsContext({
  getBootstrap: () => ({ customize: { agents: [{ id: 'main', name: 'Main agent' }] } }), app: document.body, api: async () => ({}), render() {}, bgRender() {}, notify() {},
  refreshBootstrap: async () => {}, toolPermissions: () => [], setToolPermissions() {}, escapeHtml, icon: {},
});

const ROOT = '/work/space', PATH = `${ROOT}/a/b.txt`;
const inside = { workspacePath: ROOT, withinWorkspace: true };
const draw = (operation, payload, more = {}) => {
  document.body.innerHTML = renderFileSafetyCard({ kind: 'file_safety', requestId: 'r"1', agentId: 'main', operation, payload, ...more });
  const find = selector => document.querySelector(selector), folded = find('details');
  return {
    title: find('.tool-permission-title').textContent, subtitle: find('.tool-permission-subtitle').textContent, folded: folded?.textContent || '',
    // Everything the user sees without opening anything.
    open: (() => { const copy = find('.tool-permission-shell').cloneNode(true); copy.querySelector('details')?.remove(); return copy.textContent; })(),
    boxes: [...document.querySelectorAll('pre')].map(pre => pre.textContent), warnings: [...document.querySelectorAll('.file-safety-warn')].map(node => node.textContent),
    buttons: [...document.querySelectorAll('button')].map(({ dataset: { action, scope, persistent, requestId }, disabled, textContent }) => ({ action, scope, persistent, requestId, disabled, text: textContent })), find,
  };
};

test('the title says what is about to happen, and the line below who asks and where', () => {
  for (const [operation, payload, title, subtitle] of [
    ['write_new', { ...inside, path: PATH }, '新建文件：b.txt', '主 Agent 想写进工作区的 a 文件夹'],
    ['write_new', { ...inside, path: `${ROOT}/a`, isDirectory: true, contentPreview: 'x' }, '新建文件夹：a', '主 Agent 想建在这个工作区'],
    ['write_overwrite', { ...inside, path: PATH }, '覆盖文件：b.txt', '主 Agent 想改动工作区的 a 文件夹里的文件'],
    ['edit', { ...inside, path: PATH }, '编辑文件：b.txt', '主 Agent 想改动工作区的 a 文件夹里的文件'],
    ['read', { workspacePath: ROOT, withinWorkspace: false, path: '/other/c.txt' }, '读取文件：c.txt', '主 Agent 想读取工作区外的文件夹里的文件'],
    ['read_batch', { ...inside, dir: `${ROOT}/a`, fileCount: 4 }, '读取 4 个文件', '主 Agent 想读取工作区的 a 文件夹里的文件'],
    ['move', { ...inside, src: PATH, dst: `${ROOT}/a/c.txt` }, '重命名：b.txt', '主 Agent 想移动这个工作区里的文件'],
    ['move', { workspacePath: ROOT, withinWorkspace: false, src: PATH, dst: '/other/b.txt' }, '移动：b.txt', '主 Agent 想移动文件，涉及工作区外的位置'],
    ['delete', { ...inside, stage: 'intent', paths: [PATH, `${ROOT}/c`] }, '删除 2 个项目', '主 Agent 想删除这个工作区里的文件'],
    ['delete', { ...inside, stage: 'confirm', paths: [PATH] }, '确认删除：b.txt', '主 Agent 想删除这个工作区里的文件'],
    ['bash', { workspacePath: ROOT, effectiveCwd: ROOT, cwdInsideWorkspace: true, command: 'x' }, '运行终端命令', '主 Agent 想在这个工作区运行这条命令'],
    ['bash_outside_sandbox', { command: 'x' }, '在沙箱外运行一次？', '主 Agent 想运行这条命令'],
  ]) { const card = draw(operation, payload); assert.deepEqual([card.title, card.subtitle], [title, subtitle], operation); }
  assert.equal(draw('write_new', { ...inside, path: `${ROOT}/a\u202etxt.exe` }).title, '新建文件：a\\u{202e}txt.exe', 'a name cannot turn its own reading direction');
});

test('the whole text is on the card with its length, and what is left out is said', () => {
  const text = `${'line\n'.repeat(400)}<last>`;
  for (const [operation, payload] of [['bash', { command: text }], ['bash_outside_sandbox', { command: text }], ['write_new', { path: PATH, contentPreview: text }], ['edit', { path: PATH, diffPreview: text }],
    ['write_overwrite', { path: PATH, diffPreview: text, diffHidden: 7 }], ['delete', { paths: text.split('\n') }], ['later_operation', { text }]]) {
    const card = draw(operation, payload);
    assert.ok(card.boxes.includes(operation === 'later_operation' ? JSON.stringify(payload, null, 2) : text), operation);
    assert.match(card.find('[data-approval-length]').textContent, /共 \d+ 行/, operation);
    assert.equal(card.find('pre').closest('details'), null, `${operation}: the text is never folded away`);
    if (payload.diffHidden) assert.match(card.find('[data-approval-hidden]').textContent, /还有 7 个字符没有显示/);
  }
});

test('the full path is folded only when it lies plainly in the workspace', () => {
  const plain = draw('write_new', { ...inside, path: PATH, contentPreview: 'x', contentSize: 1 });
  assert.ok(!plain.open.includes(PATH) && plain.folded.includes(PATH) && plain.folded.includes('1 字节'));
  for (const payload of [{ withinWorkspace: false }, { withinWorkspace: undefined }, { hasSymlinkInChain: true, realPath: '/real/b.txt' }, { sensitive: true, category: 'credential' }, { workspacePath: null }]) {
    const card = draw('write_overwrite', { ...inside, path: PATH, ...payload });
    assert.ok(card.open.includes(PATH), JSON.stringify(payload));
    assert.equal(card.find('.file-safety-badge').textContent, payload.withinWorkspace === undefined && 'withinWorkspace' in payload || payload.withinWorkspace === false ? '工作区外' : '工作区内');
    if (payload.realPath) assert.match(card.warnings.join(), /符号链接.*\/real\/b\.txt/);
  }
  for (const extra of [{ cwdInsideWorkspace: false }, { cwdInsideWorkspace: true, realCwd: '/real' }]) assert.ok(draw('bash', { workspacePath: ROOT, effectiveCwd: `${ROOT}/a`, command: 'x', ...extra }).open.includes(`${ROOT}/a`));
  const move = draw('move', { workspacePath: ROOT, withinWorkspace: true, src: PATH, dst: `${ROOT}/c`, dstHasSymlinkInChain: true, dstRealPath: '/real/c' });
  assert.ok(move.open.includes(PATH) && move.open.includes(`${ROOT}/c`) && move.warnings.join().includes('/real/c'));
  assert.ok(draw('delete', { ...inside, paths: [PATH] }).open.includes(PATH), 'what is deleted is always named in full');
});

test('every warning stands on its own, above the text and never folded', () => {
  const command = draw('bash', { command: 'x', risks: [{ kind: 'move' }, { kind: 'later_kind' }], sandbox: 'unavailable' });
  assert.match(command.warnings[0], /发现 2 项风险：移动文件（move）、later_kind/);
  assert.match(command.warnings[1], /系统沙箱未启用/);
  assert.ok(command.find('.file-safety-warn').compareDocumentPosition(command.find('pre')) & 4, 'a long command does not push them out of view');
  assert.match(draw('bash_outside_sandbox', { command: 'x', alreadyRan: true, refusedPaths: ['/p'] }).warnings.join(), /从头再运行一次.*重复/);
  assert.match(draw('bash_outside_sandbox', { command: 'x' }).warnings.join(), /能读写你账号里的所有文件/);
  assert.match(draw('read', { path: PATH, sensitive: true, category: 'system', exists: false }).warnings.join(), /敏感路径：系统文件（system）.*文件还不存在/);
  assert.match(draw('delete', { paths: [PATH], hasSymlinks: true }).warnings.join(), /符号链接/);
  for (const operation of ['read', 'read_batch', 'write_new', 'move', 'delete', 'bash']) draw(operation, { paths: [PATH], hasSymlinks: true, hasSymlinkInChain: true, risks: [{ kind: 'move' }] })
    .find('.tool-permission-shell').querySelectorAll('.file-safety-warn').forEach(node => assert.equal(node.closest('details'), null, operation));
});

test('the answers keep their meaning: once, this task, refuse, and always apart from them', () => {
  const taskScope = { kind: 'workspace-write', workspace: ROOT };
  const card = draw('write_new', { ...inside, path: PATH, persistentAllowed: true, taskScope });
  const id = 'r"1', base = { requestId: id, disabled: false };
  assert.deepEqual(card.buttons.map(({ text, ...button }) => button), [
    { ...base, action: 'file-safety-allow', scope: 'once', persistent: undefined }, { ...base, action: 'file-safety-allow', scope: 'task', persistent: undefined },
    { ...base, action: 'file-safety-deny', scope: undefined, persistent: undefined }, { ...base, action: 'file-safety-allow', scope: 'file', persistent: '1' }]);
  assert.equal(card.find('.is-primary').dataset.scope, 'once');
  assert.ok(!card.find('.inline-actions').contains(card.find('[data-persistent]')) && !card.find('[autofocus]'));
  assert.match(card.open, /不含删除、敏感路径和其他 Agent/);
  assert.match(card.open, /长期授权仅限当前文件、操作/);
  assert.ok(card.folded.includes(ROOT), 'the workspace the task permission covers can be looked up');
  const once = draw('move', { ...inside, src: PATH, dst: `${ROOT}/c` });
  assert.equal(once.buttons.at(-1).disabled, true);
  assert.match(once.open, /不支持长期授权/);
  assert.match(draw('bash', { command: 'x', persistentAllowed: true, taskScope: { ...taskScope, kind: 'command' } }).open, /此固定命令.*固定 npm 命令/s);
  assert.ok(draw('edit', { path: PATH }, { submitting: true }).find('fieldset').disabled);
});

test('the second step of a deletion asks for the text and says when it does not match', () => {
  const card = draw('delete', { ...inside, stage: 'confirm', paths: [PATH], expectedConfirmation: 'b.txt' }, { confirmError: '输入不匹配' });
  assert.equal(card.buttons[0].action, 'file-safety-confirm-delete');
  assert.equal(card.find('[data-file-safety-confirm-input]').placeholder, 'b.txt');
  assert.match(card.open, /请输入 b\.txt 确认/);
  assert.equal(card.find('[role=alert]').textContent, '输入不匹配');
  assert.match(draw('delete', { ...inside, stage: 'intent', paths: [PATH], reason: 'old' }).open, /原因： old.*可以找回.*还要输入文字/s);
});

test('a tool card has the same shape: the tool, who calls it, all arguments and the reach of "always"', () => {
  document.body.innerHTML = renderToolCard({ kind: 'tool', requestId: 'r', agentId: 'main', toolId: 'web_search', args: { query: '<b>' } });
  const text = selector => document.querySelector(selector).textContent;
  assert.deepEqual([text('.tool-permission-title'), text('.tool-permission-subtitle')], ['使用工具：联网搜索', '主 Agent 想调用 web_search']);
  assert.equal(text('pre'), JSON.stringify({ query: '<b>' }, null, 2));
  assert.deepEqual([...document.querySelectorAll('button')].map(b => [b.dataset.action, b.dataset.requestId, b.dataset.toolId]),
    ['allow-once', 'deny', 'allow-always'].map(name => [`tool-permission-${name}`, 'r', 'web_search']));
  assert.match(text('.approval-foot'), /只限这个 Agent 的非项目对话.*撤销/);
});
