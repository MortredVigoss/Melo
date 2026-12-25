// What scripts/check-installed-app.js checks, step by step, in the user's words.
// A step goes through the page, as the user does, and reads the result where it
// counts: the running tasks, the file on disk, the program itself.
//
// The steps only know a `shell`: installedApp/shell.js on a Mac, or a browser
// page over the same server in checkInstalledApp.browser.test.js.
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

/** Says to the user what went wrong. Any other error is a fault of the check itself. */
export class CheckError extends Error {}
const expect = (condition, message) => { if (!condition) throw new CheckError(message); };

export async function until(what, check, timeoutMs = 20_000) {
  for (const deadline = Date.now() + timeoutMs; ;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new CheckError(`等了 ${Math.round(timeoutMs / 1000)} 秒，没有等到：${what}`);
    await new Promise(done => setTimeout(done, 100));
  }
}

// ── The page ────────────────────────────────────────────────────────────

/** Runs a function in the page. It sees only its arguments and the page. */
const inPage = async (shell, work, ...args) => JSON.parse(await shell.script(`JSON.stringify((${work})(...${JSON.stringify(args)}) ?? null)`));
const count = (shell, selector, text = '') => inPage(shell, (selector, text) => [...document.querySelectorAll(selector)].filter(node => node.innerText.includes(text)).length, selector, text);
const click = (shell, what, selector, text = '') => until(what, () => inPage(shell, (selector, text) => {
  const node = [...document.querySelectorAll(selector)].find(item => item.innerText.includes(text) && !item.disabled && item.getClientRects().length);
  node?.click();
  return Boolean(node);
}, selector, text));

async function send(shell, text) {
  await until('输入框可以用', () => inPage(shell, text => {
    const composer = document.querySelector('#composer');
    if (!composer) return false;
    composer.focus();
    composer.value = text;
    composer.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  }, text));
  await click(shell, '发送按钮可以按', 'form[data-form="composer"] button[type="submit"]');
}

const STREAMING = '.message.assistant.is-streaming', FINISHED = '.message.assistant:not(.is-streaming)', STOP = '[data-action=stop-send]';
const runs = async shell => (await shell.api.get('/api/runs')).runs;
const noRuns = shell => until('任务从正在运行的列表里消失', async () => !(await runs(shell)).length);
const finished = (shell, text) => until('回复写完并显示出来', async () => await count(shell, FINISHED, text) && !await count(shell, STREAMING) && !await count(shell, STOP));

/** Shows a chat of its own in the open window. */
export async function showChat(shell, chatId) {
  await shell.api.post('/api/settings/local', { preferences: { interfaceLanguage: 'zh-CN' } });
  chatId ??= (await shell.api.post('/api/chats', { projectId: null, mode: 'chat' })).activeChat.id;
  await shell.api.post('/api/settings', { activeMode: 'chat', activeView: 'chat', selectedChatId: chatId });
  await inPage(shell, () => { window.beforeCheckReload = true; setTimeout(() => location.reload(), 0); });
  await until('页面重新载入', () => inPage(shell, () => !window.beforeCheckReload && Boolean(document.querySelector('#composer'))).catch(() => false));
  return chatId;
}

const windowClosed = async shell => {
  await until('窗口消失', async () => !(await shell.state()).visible);
  expect(shell.running() && shell.serverRunning(), '关掉窗口以后，Melo 自己也退出了');
  expect((await runs(shell)).length === 1, '关掉窗口以后，任务没有继续');
};
const windowBack = shell => until('窗口重新出现', async () => (await shell.state()).visible);

// ── The model ───────────────────────────────────────────────────────────

/** Replies that are written only as far as the check lets them. */
function heldReplies() {
  const replies = new Map();
  return {
    hold(message, parts) {
      const gates = parts.slice(1).map(() => Promise.withResolvers());
      replies.set(message, { stream: parts.flatMap((part, index) => index ? [gates[index - 1].promise, part] : [part]) });
      return index => gates[index].resolve();
    },
    reply: ({ userText }) => replies.get(userText) ?? '好的。',
  };
}

// The command stands in corner quotes in the message; the model runs it once.
const commandReply = ({ userText, toolResults }) => toolResults.length ? '命令结束。'
  : { toolCalls: [{ name: 'bash', arguments: { command: userText.match(/「(.+)」/u)[1], timeout: null, cwd: null, outside_sandbox: null } }] };

// ── The steps ───────────────────────────────────────────────────────────

const LONG = '慢慢写一段话', STOPPED = '再写一段，中途停掉', QUIT = '再写一段，中途退出';

/** `start` opens Melo, also a second time over the same data in `home`. `look` tells the user what only they can see. */
export function windowSteps({ start, model, home, look = () => {} }) {
  let shell, chatId, next;
  const written = text => until('回复正在写', () => count(shell, STREAMING, text));
  return [
    { title: '发出一个任务，关掉窗口，任务继续跑', async run() {
      shell = await start();
      chatId = await showChat(shell);
      next = model.hold(LONG, ['第一段。', '第二段。', '第三段。']);
      await send(shell, LONG);
      await written('第一段。');
      await shell.close();
      await windowClosed(shell);
      next(0);
    } },
    { title: '重新打开窗口，能看到关窗口期间的进度', async run() {
      await shell.reopen();
      await windowBack(shell);
      await until('页面接上正在写的回复', async () => await count(shell, STREAMING, '第一段。') && await count(shell, STREAMING, '第二段。'));
    } },
    { title: '关着窗口时任务做完，重新打开能看到完整结果', async run() {
      await shell.close();
      await windowClosed(shell);
      next(1);
      await noRuns(shell);
      await look(shell);
      await shell.reopen();
      await windowBack(shell);
      await finished(shell, '第三段。');
    } },
    { title: '在列表里按停止，任务真的停下', async run() {
      const more = model.hold(STOPPED, ['停止前。', '停止后。']);
      await send(shell, STOPPED);
      await written('停止前。');
      await until('顶栏出现正在运行的列表', () => count(shell, '.live-runs__toggle'));
      if (!await count(shell, '[data-action=stop-live-run]')) await click(shell, '列表可以打开', '.live-runs__toggle');
      await click(shell, '停止按钮可以按', '[data-action=stop-live-run]');
      await noRuns(shell);
      // The model goes on; nothing of it may arrive any more.
      more(0);
      await until('页面显示已经停止', async () => !await count(shell, STREAMING) && !await count(shell, STOP));
      expect(!JSON.stringify((await shell.api.get('/api/bootstrap')).activeChat?.messages).includes('停止后。'), '按了停止以后，回复还在往下写');
    } },
    { title: '任务没做完就退出，Melo 先问一句，选“只关窗口”任务继续', async run() {
      model.hold(QUIT, ['退出前。', '退出后。']);
      await send(shell, QUIT);
      await written('退出前。');
      await shell.quit();
      await answerQuit(shell, '只关窗口');
      await windowClosed(shell);
      await shell.reopen();
      await windowBack(shell);
    } },
    { title: '选“停止任务并退出”，Melo 和它的服务都干净退出', async run() {
      await shell.quit();
      await answerQuit(shell, '停止任务');
      await until('Melo 退出', () => !shell.running());
      const { code, signal } = shell.ended();
      expect(code === 0 && !signal, `Melo 没有正常退出（${signal || code}）`);
      await until('Melo 的服务退出', () => !shell.serverRunning());
    } },
    { title: '再次打开，被停的任务记为中断，没有自己重做', async run() {
      const asked = model.turns().length;
      shell = await start();
      await showChat(shell, chatId);
      await until('对话里还能看到那条消息', () => count(shell, '.message.user', QUIT));
      const saved = JSON.parse(await readFile(join(home, 'desktop/state.json'), 'utf8')).chatRuns;
      expect(saved.at(-1)?.status === 'interrupted', '记录里没有把它写成中断');
      await new Promise(done => setTimeout(done, 2000));
      expect(!(await runs(shell)).length && model.turns().length === asked, '被停的任务又自己开始了');
    } },
    { title: '没有任务时关窗口，Melo 直接退出', async run() {
      await shell.close();
      await until('Melo 退出', () => !shell.running());
      await until('Melo 的服务退出', () => !shell.serverRunning());
    } },
  ];
}

async function answerQuit(shell, answer) {
  const { question } = await until('退出前的提问出现', async () => { const state = await shell.state(); return state.question && state; });
  const button = question.buttons.find(title => title.includes(answer));
  expect(button, `提问里没有“${answer}”这个按钮`);
  await shell.press(button);
}

/** `target` is a file that does not exist, in a folder that commands may not write. */
export function sandboxSteps({ start, target }) {
  const command = `echo written > '${target}'`, card = '.file-safety-shell', outside = '在沙箱外运行一次？';
  const once = '[data-action=file-safety-allow][data-scope=once]', deny = '[data-action=file-safety-deny]';
  const onDisk = () => readFile(target, 'utf8').catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  let shell, answers = 0;
  const pressOnCard = (what, selector) => click(shell, what, `${card} ${selector}`);
  // The first card is the usual one for every command. The second one appears only when the sandbox stopped it.
  const runCommand = async () => {
    await send(shell, `运行命令「${command}」`);
    await pressOnCard('运行命令前的确认卡片出现', once);
    await until('沙箱拦下命令并弹出卡片', async () => {
      expect(await onDisk() === null, '命令没有被拦住，直接写到了文件夹外面');
      return count(shell, card, outside);
    });
  };
  const ended = async () => { answers++; await until('这次回复结束', async () => await count(shell, FINISHED) >= answers && !await count(shell, STOP)); };
  return [
    { title: '命令想写到允许的文件夹外面，被拦下并弹出卡片', async run() {
      shell = await start();
      await showChat(shell);
      await runCommand();
      expect(await count(shell, card, target), '卡片上没有写明要写到哪里');
    } },
    { title: '在卡片上拒绝，没有留下文件', async run() {
      await pressOnCard('拒绝按钮可以按', deny);
      await ended();
      expect(await onDisk() === null, '拒绝以后文件还是出现了');
    } },
    { title: '再来一次，只允许这一次，文件写成了', async run() {
      await runCommand();
      await pressOnCard('允许按钮可以按', once);
      await ended();
      expect((await onDisk())?.trim() === 'written', '允许以后文件没有写成');
      await rm(target, { force: true });
    } },
  ];
}

export const windowModel = () => { const { hold, reply } = heldReplies(); return { hold, answers: { reply } }; };
export const sandboxModel = () => ({ answers: { reply: commandReply } });
