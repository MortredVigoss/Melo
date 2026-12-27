'use strict';
const api = window.meloPet;
const messages = document.getElementById('messages');
const permissions = document.getElementById('permissions');
const status = document.getElementById('status');
const input = document.getElementById('input');
const send = document.getElementById('send');
const stop = document.getElementById('stop');
let state = { messages: [], run: { busy: false, text: '', permissions: [], tools: [] } };
let composing = false;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function renderMessages() {
  const nearBottom = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 70;
  messages.replaceChildren();
  for (const message of state.messages) {
    const article = element('article', undefined, `message ${message.role}`);
    article.append(element('span', message.role === 'assistant' ? 'Melo' : '你', 'message-label'), element('div', message.content));
    messages.append(article);
  }
  if (state.run.text) {
    const article = element('article', undefined, 'message assistant pending');
    article.append(element('span', 'Melo', 'message-label'), element('div', state.run.text));
    messages.append(article);
  }
  if (nearBottom || state.run.busy) messages.scrollTop = messages.scrollHeight;
}

function renderStatus() {
  const run = state.run;
  status.classList.toggle('error', !!run.error);
  if (run.error) status.textContent = run.error;
  else if (!run.busy) status.textContent = '';
  else if (run.permissions.length) status.textContent = '等待你的授权选择';
  else if (run.tools.length) status.textContent = run.tools.map(tool => `正在使用工具：${tool.name || tool.id}`).join('\n');
  else if (run.work) status.textContent = run.work;
  else status.textContent = ({ connecting: '正在连接 Melo…', sending: '正在发送…', waiting: 'Melo 正在处理…', replying: '正在接收回复…', tools: '正在执行工具…' })[run.phase] || 'Melo 正在处理…';
  send.disabled = run.busy || !input.value.trim();
  stop.hidden = !run.busy;
}

// Task grants intentionally last longer than a single call. Show the scope on
// the face of the card, including on a re-opened dialog, before offering Allow.
function taskCard(card, payload, language) {
  const index = Math.max(0, ['zh-CN','en','ko','ja','es'].indexOf(language));
  const word = (...variants) => variants[index];
  const schedule = payload.schedule;
  const agent = schedule?.agentId || payload.agentId;
  const tools = Array.isArray(payload.toolIds) ? payload.toolIds.filter(id => typeof id === 'string' && id.trim()) : [];
  const add = (tag, text) => { if (text) card.append(element(tag, text)); };
  const unsupported = () => {
    add('p',word('请在 Melo 主窗口核对授权详情。','Review this request in Melo.','Melo 기본 창에서 확인하세요.','Melo のメイン画面で確認してください。','Revisa esta solicitud en Melo.'));
    return null;
  };
  if (schedule) {
    const action = schedule.action ?? 'create';
    const title = ({
      create:word('创建定时任务','Create scheduled task','예약 작업 만들기','定期タスクを作成','Crear tarea programada'),
      delete:word('删除定时任务','Delete scheduled task','예약 작업 삭제','定期タスクを削除','Eliminar tarea programada'),
      pause:word('暂停定时任务','Pause scheduled task','예약 작업 일시 중지','定期タスクを一時停止','Pausar tarea programada'),
    })[action];
    if (typeof title !== 'string') return unsupported();
    add('h2', title);
    add('pre', [agent,schedule.title].filter(Boolean).join(' · '));
    add('pre', schedule.prompt);
    const when = schedule.when;
    if (!when?.timeZone || !schedule.title || !schedule.prompt) return unsupported();
    const zone = when.timeZone;
    let repeat;
    try {
      const format = new Intl.DateTimeFormat(language || 'zh-CN', { dateStyle:'medium',timeStyle:'short',timeZone:zone });
      if (when.kind === 'once' && Number.isFinite(when.at)) repeat = format.format(when.at);
      if (when.kind === 'daily' && when.time) repeat = word('每天','Daily','매일','毎日','Cada día') + ' ' + when.time;
      if (when.kind === 'weekly' && when.time && when.days?.length) {
        const day = new Intl.DateTimeFormat(language || 'zh-CN',{weekday:'short',timeZone:'UTC'});
        repeat = when.days.map(n => day.format(Date.UTC(2024,0,n))).join(', ') + ' ' + when.time;
      }
      if (when.kind === 'interval' && when.minutes > 0) repeat = word('每','Every ','매 ','毎','Cada ') + when.minutes + word(' 分钟',' min','분','分',' min');
      if (!repeat) return unsupported();
      add('pre', repeat + ' · ' + zone);
      if (action === 'create' && when.kind !== 'once' && Number.isFinite(schedule.firstRunAt)) {
        add('p', word('首次','First run','첫 실행','初回','Primera ejecución') + ' · ' + format.format(schedule.firstRunAt));
      }
    } catch { return unsupported(); }
    if (action === 'create') {
      add('p',word('到时自动运行，可读取文件并写入任务文件夹。','Runs automatically. Can read files and write in the task folder.','자동으로 실행하며 파일 읽기와 작업 폴더 쓰기를 허용합니다.','自動実行し、ファイルの読み取りとタスクフォルダへの書き込みを許可します。','Se ejecutará automáticamente. Puede leer archivos y escribir en la carpeta de la tarea.'));
      if (schedule.commands?.length) {
        add('p', word('每次执行允许的命令','Commands allowed on every run','매번 허용할 명령','毎回許可するコマンド','Comandos autorizados en cada ejecución'));
        for (const command of schedule.commands) add('pre',command);
      }
    }
    return title;
  }
  const title = word('本次任务允许','Allow for this task','이 작업에 허용','このタスクで許可','Permitir para esta tarea');
  add('h2',title);
  add('p',[agent,payload.label].filter(Boolean).join(' · '));
  add('pre',payload.task);
  add('pre',tools.join('\n'));
  if (!tools.length) return unsupported();
  if (payload.address) add('p',word('访问本机或局域网','Local network access','로컬 네트워크 접근','ローカルネットワークへの接続','Acceso a la red local'));
  if (payload.confirm?.includes('media')) add('p', word('生成媒体可能产生费用。','Media generation may incur charges.','미디어 생성 시 요금이 부과될 수 있습니다.','メディア生成には料金がかかる場合があります。','Generar contenido multimedia puede tener coste.'));
  if (payload.confirm?.includes('network')) add('p', word('允许联网','Internet access','인터넷 연결','インターネットへの接続','Acceso a Internet'));
  return title;
}

function renderPermissions() {
  const existing = new Set([...permissions.children].map(node => node.dataset.requestId));
  for (const { event, payload, language } of state.run.permissions) {
    if (!payload.requestId || existing.has(payload.requestId)) continue;
    const card = element('article', undefined, 'permission');
    card.dataset.requestId = payload.requestId;
    const task = payload.kind === 'task_scope';
    const allow = task ? taskCard(card,payload,language) : event === 'capability_request' ? '本次任务允许' : '仅这次允许';
    if (!task) card.append(element('h2', event === 'capability_request' ? 'Melo 请求临时使用能力' : 'Melo 请求执行操作'));
    // Keep the human-facing explanation first; detailed tool arguments remain reviewable.
    const operationNames = { read: '读取文件', read_batch: '读取一组文件', write_new: '创建文件', write_overwrite: '覆盖文件', edit: '编辑文件', move: '移动文件', delete: '删除文件', bash: '运行命令', bash_outside_sandbox: '在系统沙箱外运行命令，它能读写你账号里的所有文件' };
    if (event === 'capability_request') card.append(element('p', payload.prompt || payload.capabilityLabel || payload.reason || '需要你的临时授权。'));
    else if (!task) card.append(element('p', payload.address ? '访问本机或局域网上的地址' : operationNames[payload.operation] || payload.toolId || '请确认下面的操作。'));
    for (const text of [payload.reason, payload.address?.url, payload.address?.addresses?.join('\n'), payload.path, payload.src && `从：${payload.src}`, payload.dst && `到：${payload.dst}`, payload.command, payload.diffPreview, payload.contentPreview].filter(Boolean)) {
      // The box scrolls; say how much there is, so nothing below its edge goes unnoticed.
      const lines = text.split('\n').length;
      if (lines > 1 || text.length > 120) card.append(element('p', `共 ${lines} 行、${text.length} 个字符，框里可以滚动看完。`));
      card.append(element('pre', text));
    }
    if (payload.diffHidden) card.append(element('p', `原来的内容太长，被替换的部分还有 ${payload.diffHidden} 个字符没有显示，可以先打开原文件看。新的内容是完整的。`));
    if (Array.isArray(payload.paths)) card.append(element('pre', payload.paths.join('\n')));
    const details = { ...payload };
    delete details.requestId; delete details.turnRequestId; delete details.runId; delete details.chatId;
    const disclosure = element('details');
    disclosure.append(element('summary', '查看操作详情'), element('pre', JSON.stringify(details, null, 2)));
    card.append(disclosure);
    let confirmation;
    if (payload.kind === 'file_safety' && (payload.expectedConfirmation || payload.stage === 'confirm')) {
      const label = element('label', payload.expectedConfirmation ? `请输入「${payload.expectedConfirmation}」确认：` : '请输入操作要求的确认文字：');
      confirmation = element('input');
      confirmation.type = 'text';
      confirmation.autocomplete = 'off';
      confirmation.setAttribute('aria-label', '操作确认文字');
      label.append(confirmation); card.append(label);
    }
    const error = element('p', '', 'permission-error');
    const actions = element('div', undefined, 'permission-actions');
    const deny = task && ({en:'Deny',ko:'거부',ja:'拒否',es:'Rechazar'})[language] || '拒绝';
    for (const [decision, title] of [['deny', deny], ['allow', allow]]) {
      if (!title) continue;
      const button = element('button', title, decision);
      button.type = 'button';
      button.addEventListener('click', async () => {
        const buttons = [...actions.querySelectorAll('button')]; buttons.forEach(item => { item.disabled = true; });
        error.textContent = '';
        try {
          await api.permission(payload.requestId, decision, confirmation?.value || '');
          state.run.permissions = state.run.permissions.filter(item => item.payload.requestId !== payload.requestId);
          renderPermissions(); renderStatus();
        } catch (failure) { error.textContent = failure.message; }
        finally { buttons.forEach(item => { item.disabled = false; }); }
      });
      actions.append(button);
    }
    card.append(error, actions); permissions.append(card);
  }
  const wanted = new Set(state.run.permissions.map(item => item.payload.requestId));
  for (const card of [...permissions.children]) if (!wanted.has(card.dataset.requestId)) card.remove();
}

function applySnapshot(next) {
  state = next;
  renderMessages(); renderPermissions(); renderStatus();
}

api.onSnapshot(applySnapshot);
api.onEvent(({ event, payload, language }) => {
  const run = state.run;
  if (event === 'status') run.phase = payload.phase;
  if (event === 'started') run.phase = 'waiting';
  if (event === 'delta') { run.text = typeof payload.text === 'string' ? payload.text : run.text + String(payload.delta || ''); run.phase = 'replying'; renderMessages(); }
  if (event === 'tool_calls_start') { run.tools = payload.calls || []; run.phase = 'tools'; }
  if (event === 'tool_calls_done') { run.tools = []; run.phase = 'waiting'; }
  if (event === 'execution_scene') run.work = [...(payload.scene?.pipeline || []), ...(payload.scene?.operations || [])].filter(item => item.status === 'running').map(item => item.name).filter(Boolean).join(' · ');
  if (event === 'tool_permission' || event === 'capability_request') {
    run.permissions = run.permissions.filter(item => item.payload.requestId !== payload.requestId);
    run.permissions.push({ event, payload, language }); renderPermissions();
  }
  if (event === 'permission_resolved' || event === 'capability_request_closed' || event === 'tool_permission_closed') { run.permissions = run.permissions.filter(item => item.payload.requestId !== payload.requestId); renderPermissions(); }
  renderStatus();
});
api.onFocus(() => input.focus());
document.getElementById('hide').addEventListener('click', () => api.hide());
stop.addEventListener('click', () => api.stop());
input.addEventListener('input', renderStatus);
input.addEventListener('compositionstart', () => { composing = true; });
input.addEventListener('compositionend', () => { composing = false; });
input.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && !composing && event.keyCode !== 229) { event.preventDefault(); document.getElementById('composer').requestSubmit(); }
});
document.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); api.hide(); } });
document.getElementById('composer').addEventListener('submit', async event => {
  event.preventDefault();
  if (state.run.busy || !input.value.trim()) return;
  const text = input.value;
  input.value = '';
  state.run.busy = true;
  renderStatus();
  try { await api.send(text); }
  catch (error) { state.run.error = error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ''); renderStatus(); }
  finally { input.focus(); }
});
api.state().then(applySnapshot).catch(error => { status.textContent = error.message; status.className = 'error'; });
